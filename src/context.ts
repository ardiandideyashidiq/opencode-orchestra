import type { SessionMessageLike } from "./parser.js";
import type { BoostSessionClient } from "./pipeline.js";

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_CHARS = 8000;

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
  /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"]?[^\s'"]{4,}/gi,
];

/** Redacts common credential shapes before conversation context is forwarded to workers/models. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match) => {
      const eq = match.search(/[:=]/);
      if (eq > 0 && /password|secret|key|token/i.test(match.slice(0, eq))) {
        return `${match.slice(0, eq + 1)} [REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

function extractMessageText(msg: SessionMessageLike): string {
  return (msg.content ?? [])
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text!.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/**
 * Extracts a concise summary of prior conversation turns from a parent session
 * so delegated workers remain aware of earlier context when a slash command
 * (e.g. /boost, /teamwork, /swarm) is invoked mid-conversation.
 */
export async function extractConversationContext(
  sessionClient: Pick<BoostSessionClient, "context">,
  sessionID: string,
  options?: { maxTurns?: number; maxChars?: number },
): Promise<string | undefined> {
  const maxTurns = options?.maxTurns ?? DEFAULT_MAX_TURNS;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;

  let messages: readonly SessionMessageLike[];
  try {
    messages = await sessionClient.context({ sessionID });
  } catch {
    return undefined;
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return undefined;
  }

  // Drop the active turn (the last user message — typically the slash-command /
  // orchestrator prompt — plus any trailing assistant/tool-call messages) so we
  // only capture *prior* conversation turns.
  let endIndex = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type === "user") {
      endIndex = i;
      break;
    }
  }

  const turns: string[] = [];
  for (let i = endIndex - 1; i >= 0 && turns.length < maxTurns; i--) {
    const msg = messages[i];
    if (msg.type !== "user" && msg.type !== "assistant") continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    const role = msg.type === "user" ? "User" : "Assistant";
    turns.push(`[${role}]: ${text}`);
  }
  turns.reverse();

  if (turns.length === 0) {
    return undefined;
  }

  let combined = redactSecrets(turns.join("\n\n"));
  if (combined.length > maxChars) {
    const slice = combined.slice(combined.length - maxChars);
    const firstNewline = slice.indexOf("\n");
    const cleanSlice = firstNewline > 0 && firstNewline < 120 ? slice.slice(firstNewline + 1) : slice;
    combined = `...(truncated)\n${cleanSlice}`;
  }

  return combined;
}

/**
 * Combines explicit Orchestrator-supplied additionalContext with an optional
 * parent-session fallback without duplicating content.
 */
export function mergeAdditionalContext(
  explicit?: string,
  parentFallback?: string,
): string | undefined {
  const cleanExplicit = explicit?.trim();
  const cleanFallback = parentFallback?.trim();

  if (cleanExplicit && cleanFallback) {
    return `${cleanExplicit}\n\n## Prior Conversation Excerpt\n${cleanFallback}`;
  }
  return cleanExplicit || cleanFallback || undefined;
}

/**
 * Heuristic check for whether a worker report still flags material unresolved
 * issues (e.g. Fatal Functional Bug, Shallow Verification, Critical/Blocking
 * findings, or failed verification verdicts) that warrant an extra improvement
 * round when budget remains.
 */
export function hasReportUnresolvedGaps(report: string): boolean {
  if (!report.trim()) return true;

  // Explicit failure verdicts anywhere in the report
  if (/\bVERDICT\s*:\s*FAIL\b/i.test(report)) {
    return true;
  }

  // Known Issues / Findings section
  const knownIssuesMatch = report.match(
    /##\s*(?:\d+\.\s*)?(?:Known Issues|Remaining Issues|Findings)([\s\S]*?)(?=\n##\s|$)/i,
  );
  if (knownIssuesMatch) {
    const body = (knownIssuesMatch[1] ?? "").trim();
    if (
      body &&
      !/^(?:-\s*)?(?:none|n\/a|no known issues)(?:\s*\([^)]*\))?\.?$/i.test(body)
    ) {
      if (
        /\bFatal Functional Bug\b/i.test(body) ||
        /\bShallow Verification\b/i.test(body) ||
        /\b(?:Critical|Blocking)\b/i.test(body)
      ) {
        return true;
      }
      // A "Minor" label does not excuse material harm keywords (data loss,
      // crashes, corruption, security bypass, credential leaks).
      if (
        /\b(data loss|data-loss|corrupt(?:ion|ed)?|crash(?:es|ed|ing)?|security bypass|auth bypass|credential leak|secret leak|silently (?:drop|lose|delete)|los(?:e|es|ing) (?:data|rows|records)|bypass)\b/i.test(
          body,
        )
      ) {
        return true;
      }
    }
  }

  // Verification Record section: flag non-empty Shallow Verification or Unverified aspects
  const verificationMatch = report.match(
    /##\s*(?:\d+\.\s*)?Verification(?:\s+Record)?([\s\S]*?)(?=\n##\s|$)/i,
  );
  if (verificationMatch) {
    const body = verificationMatch[1] ?? "";
    const shallowLine = body.match(/Shallow Verification[^:\n]*:\s*(.+)/i);
    if (
      shallowLine &&
      shallowLine[1] &&
      !/^(?:none|n\/a|no|nothing|-)\.?$/i.test(shallowLine[1].trim().replace(/^\*+|\*+$/g, "").trim())
    ) {
      return true;
    }
  }

  // Remaining Questions & Gaps section (used by --investigate mode)
  const remainingGapsMatch = report.match(
    /#{2,3}\s*(?:\*{0,2})(?:\d+\.\s*)?Remaining Questions(?:\s*(?:&|and)\s*Gaps)?(?:\*{0,2})([\s\S]*?)(?=\n#{2,3}\s|$)/i,
  );
  if (remainingGapsMatch) {
    const body = (remainingGapsMatch[1] ?? "").trim();
    if (
      body &&
      !/^(?:-\s*)?(?:none|n\/a|no remaining (?:questions|gaps)(?:\s*(?:&|and)\s*gaps)?)(?:\s*\([^)]*\))?\.?$/i.test(
        body,
      )
    ) {
      return true;
    }
  }

  return false;
}
