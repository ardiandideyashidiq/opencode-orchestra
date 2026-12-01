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

export function parseBoostArgs(raw: string): ParsedBoostArgs {
  let mode: BoostMode = "auto";
  let rounds: number | undefined;
  let modelOverride: ModelRef | undefined;

  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const remaining: string[] = [];
  let parsingFlags = true;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (parsingFlags && tok === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags && (tok === "--investigate" || tok === "-i")) {
      mode = "investigate";
      continue;
    }
    if (parsingFlags && (tok === "--coder" || tok === "-c")) {
      mode = "coder";
      continue;
    }
    if (parsingFlags && tok.startsWith("--rounds=")) {
      const n = Number.parseInt(tok.slice("--rounds=".length), 10);
      if (Number.isFinite(n) && n >= 0 && n <= 5) rounds = n;
      continue;
    }
    if (parsingFlags && (tok === "--rounds" || tok === "-r") && i + 1 < tokens.length) {
      const n = Number.parseInt(tokens[++i], 10);
      if (Number.isFinite(n) && n >= 0 && n <= 5) rounds = n;
      continue;
    }
    if (parsingFlags && tok.startsWith("--model=")) {
      const parsed = parseModelRef(tok.slice("--model=".length));
      if (parsed) modelOverride = parsed;
      continue;
    }
    if (parsingFlags && (tok === "--model" || tok === "-m") && i + 1 < tokens.length) {
      const parsed = parseModelRef(tokens[++i]);
      if (parsed) modelOverride = parsed;
      continue;
    }
    parsingFlags = false;
    remaining.push(tok);
  }

  return {
    mode,
    rounds,
    modelOverride,
    task: remaining.join(" ").trim(),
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

  if (/\bVERDICT:\s*FAIL\b/i.test(firstLineClean)) {
    return { passed: false, reason: trimmed };
  }
  if (/\bVERDICT:\s*PASS\b/i.test(firstLineClean)) {
    return { passed: true, reason: trimmed };
  }
  if (/\bVERDICT:\s*FAIL\b/i.test(trimmed)) {
    return { passed: false, reason: trimmed };
  }
  if (/\bVERDICT:\s*PASS\b/i.test(trimmed)) {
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

export type TeamworkMode = "auto" | "swe" | "review" | "colosseum";
export type ResolvedTeamworkMode = "swe" | "review" | "colosseum";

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

  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const remaining: string[] = [];
  let parsingFlags = true;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (parsingFlags && tok === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags && (tok === "--swe" || tok === "-s")) {
      mode = "swe";
      continue;
    }
    if (parsingFlags && (tok === "--review" || tok === "-r")) {
      mode = "review";
      continue;
    }
    if (parsingFlags && (tok === "--colosseum" || tok === "-c")) {
      mode = "colosseum";
      continue;
    }
    if (parsingFlags && tok.startsWith("--mode=")) {
      const m = tok.slice("--mode=".length).toLowerCase();
      if (m === "auto" || m === "swe" || m === "review" || m === "colosseum") {
        mode = m;
      }
      continue;
    }
    if (parsingFlags && tok.startsWith("--qa-rounds=")) {
      const n = Number.parseInt(tok.slice("--qa-rounds=".length), 10);
      if (Number.isFinite(n) && n >= 0 && n <= 3) qaRounds = n;
      continue;
    }
    if (parsingFlags && tok === "--qa-rounds" && i + 1 < tokens.length) {
      const n = Number.parseInt(tokens[++i], 10);
      if (Number.isFinite(n) && n >= 0 && n <= 3) qaRounds = n;
      continue;
    }
    if (parsingFlags && tok.startsWith("--workers=")) {
      const n = Number.parseInt(tok.slice("--workers=".length), 10);
      if (Number.isFinite(n) && n >= 2 && n <= 5) workers = n;
      continue;
    }
    if (parsingFlags && (tok === "--workers" || tok === "-w") && i + 1 < tokens.length) {
      const n = Number.parseInt(tokens[++i], 10);
      if (Number.isFinite(n) && n >= 2 && n <= 5) workers = n;
      continue;
    }
    if (parsingFlags && tok.startsWith("--model=")) {
      const parsed = parseModelRef(tok.slice("--model=".length));
      if (parsed) modelOverride = parsed;
      continue;
    }
    if (parsingFlags && (tok === "--no-interview" || tok === "--skip-interview")) {
      skipInterview = true;
      continue;
    }
    if (parsingFlags && (tok === "--model" || tok === "-m") && i + 1 < tokens.length) {
      const parsed = parseModelRef(tokens[++i]);
      if (parsed) modelOverride = parsed;
      continue;
    }
    parsingFlags = false;
    remaining.push(tok);
  }

  return {
    mode,
    qaRounds,
    workers,
    skipInterview,
    modelOverride,
    task: remaining.join(" ").trim(),
  };
}

const COLOSSEUM_KEYWORDS =
  /\b(compare|versus|vs\.?|trade-?off|competing|alternatives|architecture options|benchmark approaches|colosseum|bandingkan)\b/i;

const REVIEW_KEYWORDS =
  /\b(review|audit|critique|evaluate|assess|inspect|document review|pr review|code review|tinjau|evaluasi)\b/i;

export function heuristicClassifyTeamwork(task: string): ResolvedTeamworkMode {
  if (COLOSSEUM_KEYWORDS.test(task)) return "colosseum";
  if (REVIEW_KEYWORDS.test(task) && !CODER_KEYWORDS.test(task)) return "review";
  return "swe";
}

export function parseTeamworkClassifierDecision(
  output: string,
  fallbackTask: string,
): ResolvedTeamworkMode {
  const normalized = output.trim().toLowerCase();
  if (normalized.includes("colosseum")) return "colosseum";
  if (normalized.includes("review")) return "review";
  if (normalized.includes("swe")) return "swe";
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

  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const remaining: string[] = [];
  let parsingFlags = true;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (parsingFlags && tok === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags && (tok === "--fanout" || tok === "-f")) {
      mode = "fanout";
      continue;
    }
    if (parsingFlags && (tok === "--pipeline" || tok === "-p")) {
      mode = "pipeline";
      continue;
    }
    if (parsingFlags && tok.startsWith("--mode=")) {
      const m = tok.slice("--mode=".length).toLowerCase();
      if (m === "auto" || m === "fanout" || m === "pipeline") {
        mode = m;
      }
      continue;
    }
    if (parsingFlags && tok.startsWith("--workers=")) {
      const n = Number.parseInt(tok.slice("--workers=".length), 10);
      if (Number.isFinite(n) && n >= 2 && n <= 6) workers = n;
      continue;
    }
    if (parsingFlags && (tok === "--workers" || tok === "-w") && i + 1 < tokens.length) {
      const n = Number.parseInt(tokens[++i], 10);
      if (Number.isFinite(n) && n >= 2 && n <= 6) workers = n;
      continue;
    }
    if (parsingFlags && (tok === "--worktree" || tok === "--share")) {
      useWorktree = true;
      continue;
    }
    if (parsingFlags && tok.startsWith("--model=")) {
      const parsed = parseModelRef(tok.slice("--model=".length));
      if (parsed) modelOverride = parsed;
      continue;
    }
    if (parsingFlags && (tok === "--model" || tok === "-m") && i + 1 < tokens.length) {
      const parsed = parseModelRef(tokens[++i]);
      if (parsed) modelOverride = parsed;
      continue;
    }
    parsingFlags = false;
    remaining.push(tok);
  }

  return {
    mode,
    workers,
    useWorktree,
    modelOverride,
    task: remaining.join(" ").trim(),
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
