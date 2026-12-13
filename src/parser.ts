export type BoostMode = "auto" | "coder" | "investigate";
export type ResolvedBoostMode = "coder" | "investigate";
export type BoostRouting = "auto" | "solo" | "delegate";

export interface ModelRef {
  readonly id: string;
  readonly providerID: string;
  readonly variant?: string;
}

export interface ParsedBoostArgs {
  mode: BoostMode;
  routing: BoostRouting;
  rounds?: number;
  useWorktree: boolean;
  skipVerification: boolean;
  modelOverride?: ModelRef;
  task: string;
}

export interface AssistantPartLike {
  type: string;
  text?: string;
}

export interface SessionMessageLike {
  type: string;
  content?: readonly AssistantPartLike[];
  error?: { message?: string; name?: string } | unknown;
}

export function parseModelRef(spec: string | undefined): ModelRef | undefined {
  if (!spec) return undefined;
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return {
    providerID: trimmed.slice(0, slash),
    id: trimmed.slice(slash + 1),
  };
}

function parseStrictInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

function consumeLeadingFlags(
  raw: string,
  onFlag: (
    tok: string,
    peekNext: () => string | undefined,
    consumeNext: () => string,
  ) => boolean,
): string {
  const len = raw.length;
  const skipWs = (i: number): number => {
    let idx = i;
    while (idx < len && /\s/.test(raw[idx])) idx++;
    return idx;
  };
  const readToken = (
    i: number,
  ): { token: string; start: number; end: number } | undefined => {
    const start = skipWs(i);
    if (start >= len) return undefined;
    let end = start;
    while (end < len && !/\s/.test(raw[end])) end++;
    return { token: raw.slice(start, end), start, end };
  };

  let pos = 0;
  while (pos < len) {
    const cur = readToken(pos);
    if (!cur) return "";
    if (cur.token === "--") {
      pos = cur.end;
      break;
    }
    let nextPos = cur.end;
    const peekNext = () => readToken(nextPos)?.token;
    const consumeNext = () => {
      const next = readToken(nextPos)!;
      nextPos = next.end;
      return next.token;
    };
    if (onFlag(cur.token, peekNext, consumeNext)) {
      pos = nextPos;
      continue;
    }
    pos = cur.start;
    break;
  }

  return raw.slice(pos).trim();
}

export function parseBoostArgs(raw: string): ParsedBoostArgs {
  let mode: BoostMode = "auto";
  let routing: BoostRouting = "auto";
  let rounds: number | undefined;
  let useWorktree = false;
  let skipVerification = false;
  let modelOverride: ModelRef | undefined;

  const task = consumeLeadingFlags(raw, (tok, peekNext, consumeNext) => {
    if (tok === "--investigate" || tok === "-i") {
      mode = "investigate";
      return true;
    }
    if (tok === "--coder" || tok === "-c") {
      mode = "coder";
      return true;
    }
    if (tok === "--solo" || tok === "--fast") {
      routing = "solo";
      return true;
    }
    if (tok === "--delegate" || tok === "--deep") {
      routing = "delegate";
      return true;
    }
    if (tok === "--worktree" || tok === "-w") {
      useWorktree = true;
      return true;
    }
    if (tok === "--no-verify" || tok === "--skip-verify") {
      skipVerification = true;
      return true;
    }
    if (tok.startsWith("--rounds=")) {
      const n = parseStrictInt(tok.slice("--rounds=".length));
      if (n !== undefined && n >= 0 && n <= 5) rounds = n;
      return true;
    }
    if ((tok === "--rounds" || tok === "-r") && peekNext() !== undefined) {
      const n = parseStrictInt(peekNext() ?? "");
      if (n !== undefined && n >= 0 && n <= 5) {
        consumeNext();
        rounds = n;
        return true;
      }
      return false;
    }
    if (tok.startsWith("--model=")) {
      const parsed = parseModelRef(tok.slice("--model=".length));
      if (parsed) modelOverride = parsed;
      return true;
    }
    if ((tok === "--model" || tok === "-m") && peekNext() !== undefined) {
      const parsed = parseModelRef(peekNext());
      if (parsed) {
        consumeNext();
        modelOverride = parsed;
        return true;
      }
      return false;
    }
    return false;
  });

  return {
    mode,
    routing,
    rounds,
    useWorktree,
    skipVerification,
    modelOverride,
    task,
  };
}

export function extractAssistantText(messages: readonly SessionMessageLike[]): {
  text: string;
  error?: string;
} {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== "assistant") continue;

    const textParts = (msg.content ?? [])
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text!.trim())
      .filter(Boolean);

    let errorText: string | undefined;
    if (msg.error) {
      if (typeof msg.error === "object" && msg.error !== null && "message" in msg.error) {
        errorText = String((msg.error as { message?: unknown }).message ?? "Unknown assistant error");
      } else {
        errorText = String(msg.error);
      }
    }

    if (textParts.length === 0 && !errorText) {
      continue;
    }

    return {
      text: textParts.join("\n\n"),
      ...(errorText ? { error: errorText } : {}),
    };
  }

  return { text: "" };
}

const INVESTIGATE_KEYWORDS =
  /\b(investigate|trace|explain|why|how does|root cause|find out|without modifying|read-only|analyze|audit|diagnose|cari tahu|jelaskan|kenapa|mengapa|analisis|telusuri)\b/i;

const CODER_KEYWORDS =
  /\b(implement|fix|refactor|optimize|add|create|write|build|update|migrate|patch|remove|delete|buat|perbaiki|ubah|tambah|optimasi)\b/i;

export function heuristicClassifyTask(task: string): ResolvedBoostMode {
  // Explicit read-only intent wins even when coder verbs are also present
  // (e.g. "trace X without modifying, then ...").
  if (/\b(without modifying|read[- ]only|do not modify|don't modify|jangan ubah(?:kan)?|tanpa mengubah)\b/i.test(task)) {
    return "investigate";
  }
  const hasInvestigate = INVESTIGATE_KEYWORDS.test(task);
  const hasCoder = CODER_KEYWORDS.test(task);
  if (hasInvestigate && !hasCoder) return "investigate";
  return "coder";
}

const NEGATION_TOKENS = new Set(["not", "no", "never", "bukan", "jangan", "non", "instead"]);

/**
 * Finds the earliest non-negated occurrence among candidate patterns.
 * A match is skipped when a negation token appears in the 3 words before it
 * (e.g. "bukan pipeline, ini fanout" -> fanout wins).
 */
export function earliestModeMatch<T>(
  text: string,
  candidates: ReadonlyArray<{ mode: T; pattern: RegExp }>,
): T | undefined {
  const normalized = text.trim().toLowerCase();
  let best: { mode: T; index: number } | undefined;
  for (const { mode, pattern } of candidates) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    for (const match of normalized.matchAll(re)) {
      const index = match.index ?? 0;
      // Negation scope ends at a clause separator (, . ; :): only tokens in
      // the same clause immediately before the match count as negating it.
      const clause = normalized.slice(0, index).split(/[,.;:]/).pop() ?? "";
      const before = clause.split(/[^a-z_]+/).filter(Boolean);
      const window = before.slice(-3);
      if (window.some((w) => NEGATION_TOKENS.has(w))) continue;
      if (!best || index < best.index) best = { mode, index };
      break;
    }
  }
  return best?.mode;
}

const DELEGATE_COMPLEXITY_KEYWORDS =
  /\b(deadlock|race condition|concurren(?:t|cy)|thread[- ]?safe|refactor|architect(?:ure)?|migrat(?:e|ion)|security|auth(?:entication|orization)?|vulnerabilit(?:y|ies)|corrupt(?:ion|ed)?|memory leak|performance|optimi[zs]e|root cause|audit|across|entire|all files|pipeline|worktree|test suite|integration|end-to-end|e2e|multi-?file|implement|build|redesign)\b/i;

const SOLO_SIMPLE_KEYWORDS =
  /^(?:what is|what does|where is|which file|how many|explain|summarize|typo|fix (?:a )?typo|rename|add comment|add jsdoc|format|check version)\b/i;

export function heuristicClassifyBoostRouting(
  task: string,
  mode?: ResolvedBoostMode,
): "solo" | "delegate" {
  const trimmed = task.trim();
  if (!trimmed) return "solo";
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length >= 3 || trimmed.length > 240) {
    return "delegate";
  }
  if (DELEGATE_COMPLEXITY_KEYWORDS.test(trimmed)) {
    return "delegate";
  }
  if (SOLO_SIMPLE_KEYWORDS.test(trimmed)) {
    return "solo";
  }
  if (mode === "investigate" && trimmed.length <= 120) {
    return "solo";
  }
  return "delegate";
}

export function parseClassifierDecision(output: string, fallbackTask: string): ResolvedBoostMode {
  const mode = earliestModeMatch(output, [
    { mode: "investigate" as const, pattern: /\b(?:investigate|deepinvestigator)\b/ },
    { mode: "coder" as const, pattern: /\b(?:coder|deepcoder)\b/ },
  ]);
  return mode ?? heuristicClassifyTask(fallbackTask);
}

function tryParseJsonVerdict(trimmed: string): { passed: boolean; reason: string } | undefined {
  let candidate = trimmed;
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)\n```/i);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  }
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    const rawVerdict =
      typeof parsed.verdict === "string"
        ? parsed.verdict
        : typeof parsed.status === "string"
          ? parsed.status
          : undefined;
    if (!rawVerdict) return undefined;
    const upper = rawVerdict.trim().toUpperCase();
    const rawReason =
      typeof parsed.reason === "string"
        ? parsed.reason
        : typeof parsed.detail === "string"
          ? parsed.detail
          : trimmed;
    const reason =
      rawReason.length > 1000 ? `${rawReason.slice(0, 1000)}\n...(verdict reason truncated)` : rawReason;
    if (upper === "PASS") return { passed: true, reason };
    if (upper === "FAIL" || upper === "BLOCKED") return { passed: false, reason };
  } catch {
    return undefined;
  }
  return undefined;
}

export function parseVerificationDecision(output: string): {
  passed: boolean;
  reason: string;
} {
  const trimmed = output.trim();
  const jsonVerdict = tryParseJsonVerdict(trimmed);
  if (jsonVerdict) return jsonVerdict;

  // Cap reason length so gate summaries / QA ledgers do not duplicate the
  // entire report every round (prompts ask for a concise verdict line first).
  const reason = trimmed.length > 1000 ? `${trimmed.slice(0, 1000)}\n...(verdict reason truncated)` : trimmed;
  const clean = (s: string) =>
    s
      .replace(/^\s*(?:>+|[-*+]|\d+[.)]|#{1,6})\s*/g, "")
      .replace(/[*`_]/g, "")
      .trim();
  // Anchor verdict parsing to the first 3 non-empty lines: instructions say
  // workers must start with the verdict. A PASS there wins even if the body
  // later quotes a FAIL (and vice versa).
  const headLines = trimmed
    .split(/\r?\n/)
    .map(clean)
    .filter(Boolean)
    .slice(0, 3);
  const head = headLines.join("\n");
  const passIdx = head.search(/\bVERDICT\s*[:=—-]\s*PASS\b/i);
  const failIdx = head.search(/\bVERDICT\s*[:=—-]\s*FAIL\b/i);
  if (passIdx >= 0 && (failIdx < 0 || passIdx < failIdx)) return { passed: true, reason };
  if (failIdx >= 0) return { passed: false, reason };
  const firstLine = headLines[0] ?? "";
  if (/\bFAIL\b/i.test(firstLine) && !/\bPASS\b/i.test(firstLine)) {
    return { passed: false, reason };
  }
  if (/\bPASS\b/i.test(firstLine) && !/\bFAIL\b/i.test(firstLine)) {
    return { passed: true, reason };
  }
  return { passed: false, reason };
}

export type TeamworkMode =
  | "auto"
  | "swe"
  | "swe_light"
  | "review"
  | "document_review"
  | "colosseum"
  | "discover"
  | "audit";
export type ResolvedTeamworkMode =
  | "swe"
  | "swe_light"
  | "review"
  | "document_review"
  | "colosseum"
  | "discover"
  | "audit";

export interface ParsedTeamworkArgs {
  mode: TeamworkMode;
  qaRounds?: number;
  workers?: number;
  skipInterview: boolean;
  modelOverride?: ModelRef;
  task: string;
}

export function parseTeamworkArgs(raw: string): ParsedTeamworkArgs {
  let mode: TeamworkMode = "auto";
  let qaRounds: number | undefined;
  let workers: number | undefined;
  let skipInterview = false;
  let modelOverride: ModelRef | undefined;

  const rawTask = consumeLeadingFlags(raw, (tok, peekNext, consumeNext) => {
    if (tok.toLowerCase() === "[skip-interview]") {
      skipInterview = true;
      return true;
    }
    if (tok === "--swe" || tok === "-s") {
      mode = "swe";
      return true;
    }
    if (tok === "--swe-light" || tok === "--light") {
      mode = "swe_light";
      return true;
    }
    if (tok === "--review" || tok === "-r") {
      mode = "review";
      return true;
    }
    if (tok === "--doc-review" || tok === "--document-review") {
      mode = "document_review";
      return true;
    }
    if (tok === "--colosseum" || tok === "-c") {
      mode = "colosseum";
      return true;
    }
    if (tok === "--discover" || tok === "-d") {
      mode = "discover";
      return true;
    }
    if (tok === "--audit" || tok === "-a") {
      mode = "audit";
      return true;
    }
    if (tok.startsWith("--mode=")) {
      const m = tok.slice("--mode=".length).toLowerCase();
      if (
        m === "auto" ||
        m === "swe" ||
        m === "swe_light" ||
        m === "review" ||
        m === "document_review" ||
        m === "colosseum" ||
        m === "discover" ||
        m === "audit"
      ) {
        mode = m;
      }
      return true;
    }
    if (tok.startsWith("--qa-rounds=")) {
      const n = parseStrictInt(tok.slice("--qa-rounds=".length));
      if (n !== undefined && n >= 0 && n <= 3) qaRounds = n;
      return true;
    }
    if (tok === "--qa-rounds" && peekNext() !== undefined) {
      const n = parseStrictInt(peekNext() ?? "");
      if (n !== undefined && n >= 0 && n <= 3) {
        consumeNext();
        qaRounds = n;
        return true;
      }
      return false;
    }
    if (tok.startsWith("--workers=")) {
      const n = parseStrictInt(tok.slice("--workers=".length));
      if (n !== undefined && n >= 2 && n <= 5) workers = n;
      return true;
    }
    if ((tok === "--workers" || tok === "-w") && peekNext() !== undefined) {
      const n = parseStrictInt(peekNext() ?? "");
      if (n !== undefined && n >= 2 && n <= 5) {
        consumeNext();
        workers = n;
        return true;
      }
      return false;
    }
    if (tok.startsWith("--model=")) {
      const parsed = parseModelRef(tok.slice("--model=".length));
      if (parsed) modelOverride = parsed;
      return true;
    }
    if (tok === "--no-interview" || tok === "--skip-interview") {
      skipInterview = true;
      return true;
    }
    if ((tok === "--model" || tok === "-m") && peekNext() !== undefined) {
      const parsed = parseModelRef(peekNext());
      if (parsed) {
        consumeNext();
        modelOverride = parsed;
        return true;
      }
      return false;
    }
    return false;
  });

  let task = rawTask;
  if (/(?:^|\s)\[skip-interview\](?=\s|$)/i.test(task)) {
    skipInterview = true;
    task = task
      .replace(/^[ \t]*\[skip-interview\][ \t]*(?:\r?\n|$)/gim, "")
      .replace(/([ \t]*)\[skip-interview\]([ \t]*)(?=\r?\n|$)/gi, "")
      .replace(/(^|[ \t]+)\[skip-interview\][ \t]+/gi, (_m, lead: string) =>
        lead ? " " : "",
      )
      .trim();
  }

  return {
    mode,
    qaRounds,
    workers,
    skipInterview,
    modelOverride,
    task,
  };
}

const COLOSSEUM_KEYWORDS =
  /\b(compare|versus|vs\.?|trade-?off|competing|alternatives|architecture options|benchmark approaches|colosseum|bandingkan)\b/i;

const AUDIT_KEYWORDS =
  /\b(audit|forensic|compliance|security audit|vulnerability|hardening|post-?mortem|verify claims|deep audit)\b/i;

const DISCOVER_KEYWORDS =
  /\b(discover|explore|investigate|trace|understand|root cause|how does|map out|deep dive|research|telusuri|jelaskan|analisis|cari tahu)\b/i;

const REVIEW_KEYWORDS =
  /\b(review|critique|evaluate|assess|inspect|document review|pr review|code review|tinjau|evaluasi)\b/i;

export function heuristicClassifyTeamwork(task: string): ResolvedTeamworkMode {
  if (COLOSSEUM_KEYWORDS.test(task)) return "colosseum";
  if (AUDIT_KEYWORDS.test(task) && !CODER_KEYWORDS.test(task)) return "audit";
  if (DISCOVER_KEYWORDS.test(task) && !CODER_KEYWORDS.test(task)) return "discover";
  if (REVIEW_KEYWORDS.test(task) && !CODER_KEYWORDS.test(task)) return "review";
  return "swe";
}

export function parseTeamworkClassifierDecision(
  output: string,
  fallbackTask: string,
): ResolvedTeamworkMode {
  const mode = earliestModeMatch(output, [
    { mode: "colosseum" as const, pattern: /\bcolosseum\b/ },
    { mode: "discover" as const, pattern: /\bdiscover\b/ },
    { mode: "audit" as const, pattern: /\baudit\b/ },
    { mode: "document_review" as const, pattern: /\bdocument_review\b/ },
    { mode: "review" as const, pattern: /\breview\b/ },
    { mode: "swe_light" as const, pattern: /\bswe_light\b/ },
    { mode: "swe" as const, pattern: /\bswe\b/ },
  ]);
  return mode ?? heuristicClassifyTeamwork(fallbackTask);
}

export type SwarmMode = "auto" | "fanout" | "pipeline";
export type ResolvedSwarmMode = "fanout" | "pipeline";

export interface ParsedSwarmArgs {
  mode: SwarmMode;
  workers?: number;
  useWorktree: boolean;
  modelOverride?: ModelRef;
  task: string;
}

export function parseSwarmArgs(raw: string): ParsedSwarmArgs {
  let mode: SwarmMode = "auto";
  let workers: number | undefined;
  let useWorktree = false;
  let modelOverride: ModelRef | undefined;

  const task = consumeLeadingFlags(raw, (tok, peekNext, consumeNext) => {
    if (tok === "--fanout" || tok === "-f") {
      mode = "fanout";
      return true;
    }
    if (tok === "--pipeline" || tok === "-p") {
      mode = "pipeline";
      return true;
    }
    if (tok.startsWith("--mode=")) {
      const m = tok.slice("--mode=".length).toLowerCase();
      if (m === "auto" || m === "fanout" || m === "pipeline") {
        mode = m;
      }
      return true;
    }
    if (tok.startsWith("--workers=")) {
      const n = parseStrictInt(tok.slice("--workers=".length));
      if (n !== undefined && n >= 2 && n <= 6) workers = n;
      return true;
    }
    if ((tok === "--workers" || tok === "-w") && peekNext() !== undefined) {
      const n = parseStrictInt(peekNext() ?? "");
      if (n !== undefined && n >= 2 && n <= 6) {
        consumeNext();
        workers = n;
        return true;
      }
      return false;
    }
    if (tok === "--worktree" || tok === "--share") {
      useWorktree = true;
      return true;
    }
    if (tok.startsWith("--model=")) {
      const parsed = parseModelRef(tok.slice("--model=".length));
      if (parsed) modelOverride = parsed;
      return true;
    }
    if ((tok === "--model" || tok === "-m") && peekNext() !== undefined) {
      const parsed = parseModelRef(peekNext());
      if (parsed) {
        consumeNext();
        modelOverride = parsed;
        return true;
      }
      return false;
    }
    return false;
  });

  return {
    mode,
    workers,
    useWorktree,
    modelOverride,
    task,
  };
}

const PIPELINE_KEYWORDS =
  /\b(multi-stage|pipeline|end-to-end|design and verify|generate and critique|full audit|comprehensive|migrate|redesign|build and test)\b/i;

export function heuristicClassifySwarm(task: string): ResolvedSwarmMode {
  if (PIPELINE_KEYWORDS.test(task)) return "pipeline";
  return "fanout";
}

export function parseSwarmClassifierDecision(
  output: string,
  fallbackTask: string,
): ResolvedSwarmMode {
  const mode = earliestModeMatch(output, [
    { mode: "pipeline" as const, pattern: /\bpipeline\b/ },
    { mode: "fanout" as const, pattern: /\b(?:fanout|fan-out)\b/ },
    { mode: "fanout" as const, pattern: /\bsimple\b/ },
  ]);
  return mode ?? heuristicClassifySwarm(fallbackTask);
}

export function parseSwarmSlices(output: string, count: number, task: string): string[] {
  const rawLines = output.split(/\r?\n/);
  const listMarker = /^\s*(?:[-*+]|\d+[.)])\s+/;
  const listLines = rawLines
    .filter((line) => listMarker.test(line))
    .map((line) => line.replace(listMarker, "").trim())
    .filter((line) => line.length >= 6);

  const lines =
    listLines.length > 0
      ? listLines
      : rawLines
          .map((line) => line.trim())
          .filter((line) => line.length >= 6);

  if (lines.length >= count) {
    return lines.slice(0, count);
  }

  const defaults = [
    `Core architecture, primary code paths, and direct requirements for: ${task}`,
    `Edge cases, error handling, failure modes, and hidden assumptions for: ${task}`,
    `Testing, verification strategy, performance, and integration impact for: ${task}`,
    `Security, concurrency, and backward-compatibility implications for: ${task}`,
    `Alternative designs, maintainability, and simplification opportunities for: ${task}`,
    `Documentation, developer experience, and operational readiness for: ${task}`,
  ];

  const merged = [...lines];
  for (const fallback of defaults) {
    if (merged.length >= count) break;
    merged.push(fallback);
  }
  return merged.slice(0, count);
}
