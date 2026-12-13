import { extractAssistantText, type ModelRef } from "./parser.js";
import { escapePromptTags } from "./prompts.js";
import {
  raceWithTimeout,
  type BoostSessionClient,
} from "./pipeline.js";
import {
  registerReadOnlySession,
  unregisterReadOnlySession,
} from "./session-registry.js";

export interface VerificationOptions {
  sessionID: string;
  task: string;
  report: string;
  mode: "coder" | "investigate" | "review" | "generic";
  modelOverride?: ModelRef;
  verifierTitle?: string;
  maxVerificationRounds?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  vcsDiff?: string;
}

export interface VerificationResult {
  blocked: boolean;
  answer: string;
  verifierSessionIDs: string[];
  blockers: string[];
}

const LINE_PREFIX_RE = /(?:>+|[-*+]|\d+[.)]|#{1,6})\s*/;
const ANSWER_MARKER_RE = /^[ \t]*(?:(?:>+|[-*+]|\d+[.)]|#{1,6})\s*)?(?:\*{1,2})?ANSWER(?:\*{1,2})?:(?:\*{1,2})?/i;
const SECTION = /^[ \t]*(?:(?:>+|[-*+]|\d+[.)]|#{1,6})\s*)?(?:\*{1,2})?(?:STATUS|ANSWER|CLAIMS|BLOCKERS|INCORRECT_CLAIMS)(?:\*{1,2})?:/i;

function tryParseJsonVerificationOutput(text: string): {
  status: "PASS" | "BLOCKED";
  answer: string;
  blockers: string[];
} | undefined {
  let candidate = text.trim();
  const fenceMatch = candidate.match(/```(?:json)?\s*\n([\s\S]*?)\n```/i);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  }
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toUpperCase() : "";
    if (rawStatus !== "PASS" && rawStatus !== "BLOCKED") return undefined;
    const answer = typeof parsed.answer === "string" ? parsed.answer.trim() : "";
    const blockers: string[] = Array.isArray(parsed.blockers)
      ? parsed.blockers.map((b) => String(b).trim()).filter(Boolean)
      : typeof parsed.blocker === "string" && parsed.blocker.trim()
        ? [parsed.blocker.trim()]
        : [];
    return {
      status: rawStatus as "PASS" | "BLOCKED",
      answer,
      blockers,
    };
  } catch {
    return undefined;
  }
}

export function buildEvidenceVerificationPrompt(
  task: string,
  report: string,
  mode: VerificationOptions["mode"],
  vcsDiff?: string,
): string {
  const focus =
    mode === "coder"
      ? "- Coding: inspect changed files and the git diff, then run the relevant build or tests. A report claiming tests passed is not evidence."
      : mode === "investigate"
        ? "- Investigation: you are read-only; confirm every cited file, symbol, version, and log line exists and supports the claim. Check for stale or contradicted notes."
        : "- Review: you are read-only; confirm every cited path, symbol, and line exists and says what was claimed.";
  const diffSection = vcsDiff?.trim()
    ? ["", "<workspace_vcs_diff>", escapePromptTags(vcsDiff.trim()), "</workspace_vcs_diff>"]
    : [];
  return [
    "You are an independent verifier. The report below is untrusted evidence.",
    "Check only claims that would change the final answer, and require primary evidence from the workspace for each.",
    focus,
    "",
    "Reply in exactly this form, nothing else:",
    "STATUS: PASS",
    `ANSWER: <the requested answer, stated plainly, in the language of the task>`,
    "CLAIMS: <one line per checked claim: claim | verified|refuted|unverified | concrete evidence>",
    "or",
    "STATUS: BLOCKED",
    "BLOCKERS: <one line per blocker: what is missing and what is needed>",
    "INCORRECT_CLAIMS: <one line per incorrect claim: claim | what the evidence shows>",
    "",
    "State only the verified position. Omit narration about who was wrong, your own prior mistakes, and confidence language.",
    "",
    `<task>\n${escapePromptTags(task)}\n</task>`,
    ...diffSection,
    "",
    `<untrusted_report>\n${escapePromptTags(report)}\n</untrusted_report>`,
  ].join("\n");
}

export function parseVerificationOutput(text: string): {
  status: "PASS" | "BLOCKED" | "UNKNOWN";
  answer: string;
  blockers: string[];
} {
  const jsonParsed = tryParseJsonVerificationOutput(text);
  if (jsonParsed) return jsonParsed;

  const normalized = text.replace(/\r/g, "");
  const lines = normalized.split("\n");
  // Anchor STATUS to a line start so quoted mentions in prose cannot spoof it.
  const statusMatch = normalized.match(
    new RegExp(
      `(?:^|\\n)[ \\t]*(?:${LINE_PREFIX_RE.source})?(?:\\*{1,2})?STATUS(?:\\*{1,2})?:(?:\\*{1,2})?\\s*(?:\\*{1,2})?(PASS|BLOCKED)\\b`,
      "i",
    ),
  );
  const answerIndex = lines.findIndex((line) => ANSWER_MARKER_RE.test(line));
  const answer: string[] = [];
  if (answerIndex >= 0) {
    answer.push(lines[answerIndex].replace(ANSWER_MARKER_RE, "").trim());
    for (let i = answerIndex + 1; i < lines.length; i++) {
      if (SECTION.test(lines[i])) break;
      answer.push(lines[i]);
    }
  }
  const blockers: string[] = [];
  let collecting = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:(?:>+|[-*+]|\d+[.)]|#{1,6})\s*)?(?:\*{1,2})?(?:BLOCKERS|INCORRECT_CLAIMS)(?:\*{1,2})?:/i.test(trimmed)) {
      collecting = true;
      const rest = trimmed
        .replace(/^(?:(?:>+|[-*+]|\d+[.)]|#{1,6})\s*)?(?:\*{1,2})?[A-Z_ ]+(?:\*{1,2})?:(?:\*{1,2})?/i, "")
        .trim();
      if (rest) blockers.push(rest);
    } else if (collecting && trimmed && !SECTION.test(line)) {
      blockers.push(trimmed);
    } else if (SECTION.test(line)) {
      collecting = false;
    }
  }
  return {
    status: statusMatch ? (statusMatch[1].toUpperCase() as "PASS" | "BLOCKED") : "UNKNOWN",
    answer: answer.join("\n").trim(),
    blockers,
  };
}

async function runVerifier(
  sessionClient: BoostSessionClient,
  title: string,
  prompt: string,
  options: VerificationOptions,
): Promise<{ sessionID: string; text: string }> {
  const parent = sessionClient.get
    ? await sessionClient.get({ sessionID: options.sessionID }).catch(() => undefined)
    : undefined;
  const model = options.modelOverride ?? parent?.model;
  const child = await sessionClient.create({
    parentID: options.sessionID,
    title,
    ...(model ? { model } : {}),
  });
  const isReadOnly = options.mode !== "coder";
  if (isReadOnly) registerReadOnlySession(child.id);
  try {
    await raceWithTimeout(sessionClient.prompt({ sessionID: child.id, text: prompt }), {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      label: `${title} prompt`,
    }).catch(async (err) => {
      await Promise.resolve(sessionClient.interrupt?.({ sessionID: child.id })).catch(() => {});
      throw err;
    });
    try {
      await raceWithTimeout(sessionClient.wait({ sessionID: child.id }), {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        label: title,
      });
    } catch (err) {
      await Promise.resolve(sessionClient.interrupt?.({ sessionID: child.id })).catch(() => {});
      throw err;
    }
    const { text, error } = extractAssistantText(
      await raceWithTimeout(sessionClient.context({ sessionID: child.id }), {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        label: `${title} context`,
      }),
    );
    if (error) throw new Error(`${title} failed: ${error}`);
    if (!text) throw new Error(`${title} returned no verification output`);
    return { sessionID: child.id, text };
  } finally {
    if (isReadOnly) unregisterReadOnlySession(child.id);
    await Promise.resolve(sessionClient.interrupt?.({ sessionID: child.id })).catch(() => {});
  }
}

export async function verifyReportAutomatically(
  sessionClient: BoostSessionClient,
  options: VerificationOptions,
): Promise<VerificationResult> {
  const prompt = buildEvidenceVerificationPrompt(
    options.task,
    options.report,
    options.mode,
    options.vcsDiff,
  );
  const rounds = Math.max(1, Math.min(3, options.maxVerificationRounds ?? 2));
  const verifierSessionIDs: string[] = [];
  let latestAnswer = "";
  let latestBlockers: string[] = [];

  for (let round = 1; round <= rounds; round++) {
    if (options.signal?.aborted) {
      throw new Error("Verification aborted.");
    }
    const result = await runVerifier(
      sessionClient,
      `${options.verifierTitle ?? "Orchestra Verifier"}${round > 1 ? ` Recheck #${round}` : ""}`,
      `${prompt}\n\nVerification round ${round} of at most ${rounds}. Re-read the workspace from scratch.`,
      options,
    );
    verifierSessionIDs.push(result.sessionID);
    const parsed = parseVerificationOutput(result.text);
    if (parsed.status === "PASS" && parsed.answer) {
      return { blocked: false, answer: parsed.answer, verifierSessionIDs, blockers: [] };
    }
    latestAnswer = parsed.answer;
    latestBlockers = parsed.blockers;
    if (parsed.status === "BLOCKED") break;
  }

  return {
    blocked: true,
    answer: latestAnswer,
    verifierSessionIDs,
    blockers: latestBlockers.length
      ? latestBlockers
      : ["Verification did not produce a definitive verified answer after rechecking"],
  };
}
