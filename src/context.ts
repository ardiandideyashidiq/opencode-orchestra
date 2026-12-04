import type { SessionMessageLike } from "./parser.js";
import type { BoostSessionClient } from "./pipeline.js";

const DEFAULT_MAX_TURNS = 6;
const DEFAULT_MAX_CHARS = 4000;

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
  for (let i = Math.max(0, endIndex - maxTurns * 2); i < endIndex; i++) {
    const msg = messages[i];
    if (msg.type !== "user" && msg.type !== "assistant") continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    const role = msg.type === "user" ? "User" : "Assistant";
    turns.push(`[${role}]: ${text}`);
  }

  if (turns.length === 0) {
    return undefined;
  }

  const recent = turns.slice(-maxTurns);
  let combined = recent.join("\n\n");
  if (combined.length > maxChars) {
    combined = `...(truncated)\n${combined.slice(combined.length - maxChars)}`;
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
 * issues (e.g. Fatal Functional Bug, Shallow Verification) that warrant an
 * extra improvement round when budget remains.
 */
export function hasReportUnresolvedGaps(report: string): boolean {
  const knownIssuesMatch = report.match(
    /##\s*4\.\s*Known Issues([\s\S]*?)(?=##\s*5\.|$)/i,
  );
  if (knownIssuesMatch) {
    const body = knownIssuesMatch[1] ?? "";
    if (/\bFatal Functional Bug\b/i.test(body)) {
      return true;
    }
  }
  return false;
}
