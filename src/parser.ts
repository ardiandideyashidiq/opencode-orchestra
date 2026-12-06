export type BoostMode = "auto" | "coder" | "investigate";
export type ResolvedBoostMode = "coder" | "investigate";

export interface ModelRef {
  readonly id: string;
  readonly providerID: string;
  readonly variant?: string;
}

export interface ParsedBoostArgs {
  mode: BoostMode;
  rounds?: number;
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
  let rounds: number | undefined;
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
    rounds,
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
  const hasInvestigate = INVESTIGATE_KEYWORDS.test(task);
  const hasCoder = CODER_KEYWORDS.test(task);
  if (hasInvestigate && !hasCoder) return "investigate";
  return "coder";
}

export function parseClassifierDecision(output: string, fallbackTask: string): ResolvedBoostMode {
  const normalized = output.trim().toLowerCase();
  if (normalized.includes("investigate") || normalized.includes("deepinvestigator")) {
    return "investigate";
  }
  if (normalized.includes("coder") || normalized.includes("deepcoder")) {
    return "coder";
  }
  return heuristicClassifyTask(fallbackTask);
}

export function parseVerificationDecision(output: string): {
  passed: boolean;
  reason: string;
} {
  const trimmed = output.trim();
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const firstLineClean = firstLine.replace(/[*`_]/g, "").trim();
  const cleaned = trimmed.replace(/[*`_]/g, "");

  if (/\bVERDICT:\s*FAIL\b/i.test(firstLineClean)) {
    return { passed: false, reason: trimmed };
  }
  if (/\bVERDICT:\s*PASS\b/i.test(firstLineClean)) {
    return { passed: true, reason: trimmed };
  }
  if (/\bVERDICT:\s*FAIL\b/i.test(cleaned)) {
    return { passed: false, reason: trimmed };
  }
  if (/\bVERDICT:\s*PASS\b/i.test(cleaned)) {
    return { passed: true, reason: trimmed };
  }
  if (/\bFAIL\b/i.test(firstLineClean) && !/\bPASS\b/i.test(firstLineClean)) {
    return { passed: false, reason: trimmed };
  }
  if (/\bPASS\b/i.test(firstLineClean) && !/\bFAIL\b/i.test(firstLineClean)) {
    return { passed: true, reason: trimmed };
  }
  return { passed: false, reason: trimmed };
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
  const skipPrefixMatch = task.match(/^\[skip-interview\]\s*/i);
  if (skipPrefixMatch) {
    skipInterview = true;
    task = task.slice(skipPrefixMatch[0].length);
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
  /\b(discover|explore|investigate|trace|understand|root cause|how does|map out|deep dive|research)\b/i;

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
  const normalized = output.trim().toLowerCase();
  if (/\bcolosseum\b/.test(normalized)) return "colosseum";
  if (/\bdiscover\b/.test(normalized)) return "discover";
  if (/\baudit\b/.test(normalized)) return "audit";
  if (/\bdocument_review\b/.test(normalized)) return "document_review";
  if (/\breview\b/.test(normalized)) return "review";
  if (/\bswe_light\b/.test(normalized)) return "swe_light";
  if (/\bswe\b/.test(normalized)) return "swe";
  return heuristicClassifyTeamwork(fallbackTask);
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
  const normalized = output.trim().toLowerCase();
  if (normalized.includes("pipeline")) return "pipeline";
  if (normalized.includes("fanout") || normalized.includes("simple")) return "fanout";
  return heuristicClassifySwarm(fallbackTask);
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
