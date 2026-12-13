import { checkPeerWait, getBoardHead, type PluginStorage } from "./board.js";

export const READ_ONLY_STRIPPED_TOOLS = [
  "write",
  "edit",
  "patch",
  "multiedit",
  "apply_patch",
  "notebook_edit",
  "write_file",
  "edit_file",
  "delete_file",
  "create_file",
  "move_file",
  "mkdir",
  "rm",
  "bash",
  "shell",
  "sh",
  "exec",
  "terminal",
  "run_command",
  "boost",
  "teamwork",
  "swarm",
  "swarm_spawn",
  "swarm_kill",
  "swarm_model",
  "swarm_channel",
  "swarm_title",
  "orchestra_cancel",
  "subagent",
  "task",
] as const;

const READ_ONLY_BLOCKED_SET = new Set<string>(READ_ONLY_STRIPPED_TOOLS);
const READ_ONLY_BLOCKED_PATTERN =
  /(?:^|_)(?:write|edit|patch|delete|remove|create_file|move_file|bash|shell|exec|terminal|run_command|apply_patch|mkdir|rm|touch)(?:$|_)/i;

/** Normalizes camelCase / kebab-case / spaced tool names for matching, e.g. `WriteFile` -> `write_file`. */
export function normalizeToolName(toolName: string): string {
  return toolName
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

export function isReadOnlyBlockedTool(toolName: string): boolean {
  const normalized = normalizeToolName(toolName);
  return READ_ONLY_BLOCKED_SET.has(normalized) || READ_ONLY_BLOCKED_PATTERN.test(normalized);
}

export interface SwarmWorkerMeta {
  boardId: string;
  workerId: string;
  lastSeenSeq: number;
  parkGuardCount: number;
}

export type CoordinatorRole = "boost" | "teamwork" | "swarm";

export interface CoordinatorSessionMeta {
  role: CoordinatorRole;
  directive?: string;
  allowedTools?: ReadonlySet<string>;
  registeredAt: number;
  injections: number;
  maxInjections: number;
  ttlMs: number;
}

export interface RegisterCoordinatorOptions {
  directive?: string;
  allowedTools?: readonly string[];
  maxInjections?: number;
  ttlMs?: number;
  now?: number;
}

const MAX_PARK_GUARD_WAKES = 2;
const DEFAULT_COORDINATOR_TTL_MS = 10 * 60 * 1000;
const DEFAULT_COORDINATOR_MAX_INJECTIONS: Record<CoordinatorRole, number> = {
  boost: 4,
  swarm: 4,
  teamwork: 8,
};

const readOnlySessions = new Map<string, number>();
const swarmWorkerSessions = new Map<string, SwarmWorkerMeta>();
const coordinatorSessions = new Map<string, CoordinatorSessionMeta>();
const idleInFlight = new Set<string>();
const workerTurnLimits = new Map<string, { count: number; maxTurns: number; refs: number }>();
const explorationBudgets = new Map<string, { count: number; maxCalls: number; refs: number; warned80: boolean }>();
const generatorInvocations = new Map<string, { count: number; maxInvocations: number; refs: number }>();
const pendingRuns = new Map<string, Set<string>>();
const boardOwners = new Map<string, Set<string>>();

export function registerBoardOwner(boardId: string, sessionID: string): void {
  let owners = boardOwners.get(boardId);
  if (!owners) {
    owners = new Set<string>();
    boardOwners.set(boardId, owners);
  }
  owners.add(sessionID);
}

export function isBoardOwnerSession(boardId: string, sessionID: string | undefined): boolean {
  if (!sessionID) return false;
  return boardOwners.get(boardId)?.has(sessionID) ?? false;
}

export function boardHasOwner(boardId: string): boolean {
  return (boardOwners.get(boardId)?.size ?? 0) > 0;
}

export function clearBoardOwners(boardId?: string): void {
  if (boardId === undefined) boardOwners.clear();
  else boardOwners.delete(boardId);
}

export const WAIT_FOR_ORCHESTRA =
  "Wait for Orchestra's completion turn. Do not solve, investigate, edit, test, dispatch more agents, or give a preliminary answer. End this turn silently. Keep worker handoffs and verification internal.";
export const ORCHESTRA_COMPLETION = "opencode.orchestra.completion";

export function hasPendingRun(sessionID: string): boolean {
  return pendingRuns.has(sessionID);
}

export function holdCoordinator(sessionID: string, runID: string): () => void {
  const runs = pendingRuns.get(sessionID) ?? new Set<string>();
  pendingRuns.set(sessionID, runs);
  runs.add(runID);
  return () => {
    runs.delete(runID);
    if (!runs.size && pendingRuns.get(sessionID) === runs) pendingRuns.delete(sessionID);
  };
}

const EXPLORATION_TOOL_PATTERN =
  /^(?:read|read_file|grep|grep_search|glob|find|find_by_name|list|list_dir|search|view_file)/i;

export function isExplorationTool(toolName: string): boolean {
  return EXPLORATION_TOOL_PATTERN.test(toolName.trim());
}

export function registerExplorationBudget(sessionID: string, maxCalls: number): void {
  if (maxCalls > 0) {
    const existing = explorationBudgets.get(sessionID);
    if (existing) {
      existing.refs += 1;
      existing.maxCalls = Math.max(existing.maxCalls, maxCalls);
      return;
    }
    explorationBudgets.set(sessionID, { count: 0, maxCalls, refs: 1, warned80: false });
  }
}

export function unregisterExplorationBudget(sessionID: string): void {
  const entry = explorationBudgets.get(sessionID);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs <= 0) explorationBudgets.delete(sessionID);
}

export function recordExplorationCall(sessionID: string): {
  count: number;
  maxCalls: number;
  exceeded: boolean;
} | undefined {
  const entry = explorationBudgets.get(sessionID);
  if (!entry) return undefined;
  entry.count += 1;
  return {
    count: entry.count,
    maxCalls: entry.maxCalls,
    exceeded: entry.count > entry.maxCalls,
  };
}

export function registerMaxGeneratorInvocations(
  sessionID: string,
  maxInvocations: number,
): void {
  if (maxInvocations > 0) {
    const existing = generatorInvocations.get(sessionID);
    if (existing) {
      existing.refs += 1;
      existing.maxInvocations = Math.max(existing.maxInvocations, maxInvocations);
      return;
    }
    generatorInvocations.set(sessionID, { count: 0, maxInvocations, refs: 1 });
  }
}

export function unregisterMaxGeneratorInvocations(sessionID: string): void {
  const entry = generatorInvocations.get(sessionID);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs <= 0) generatorInvocations.delete(sessionID);
}

export function registerWorkerTurnLimit(sessionID: string, maxTurns: number): void {
  if (maxTurns > 0) {
    const existing = workerTurnLimits.get(sessionID);
    if (existing) {
      existing.refs += 1;
      existing.maxTurns = Math.max(existing.maxTurns, maxTurns);
      return;
    }
    workerTurnLimits.set(sessionID, { count: 0, maxTurns, refs: 1 });
  }
}

export function unregisterWorkerTurnLimit(sessionID: string): void {
  const entry = workerTurnLimits.get(sessionID);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs <= 0) workerTurnLimits.delete(sessionID);
}

export function recordWorkerTurn(sessionID: string): {
  count: number;
  maxTurns: number;
  exceeded: boolean;
} | undefined {
  const entry = workerTurnLimits.get(sessionID);
  if (!entry) return undefined;
  entry.count += 1;
  return {
    count: entry.count,
    maxTurns: entry.maxTurns,
    exceeded: entry.count > entry.maxTurns,
  };
}

function isCoordinatorExpired(
  meta: CoordinatorSessionMeta,
  now: number,
): boolean {
  return (
    now - meta.registeredAt >= meta.ttlMs ||
    meta.injections >= meta.maxInjections
  );
}

export function registerCoordinatorSession(
  sessionID: string,
  role: CoordinatorRole,
  options?: RegisterCoordinatorOptions,
): void {
  coordinatorSessions.set(sessionID, {
    role,
    directive: options?.directive,
    allowedTools: options?.allowedTools ? new Set(options.allowedTools) : undefined,
    registeredAt: options?.now ?? Date.now(),
    injections: 0,
    maxInjections:
      options?.maxInjections ?? DEFAULT_COORDINATOR_MAX_INJECTIONS[role],
    ttlMs: options?.ttlMs ?? DEFAULT_COORDINATOR_TTL_MS,
  });
}

export function unregisterCoordinatorSession(sessionID: string): void {
  coordinatorSessions.delete(sessionID);
}

export function isCoordinatorSession(
  sessionID: string,
  now = Date.now(),
): boolean {
  const meta = coordinatorSessions.get(sessionID);
  if (!meta) return false;
  if (isCoordinatorExpired(meta, now)) {
    coordinatorSessions.delete(sessionID);
    return false;
  }
  return true;
}

/**
 * Clears coordinator session state on `experimental.idle`:
 * - Immediately clears `boost` and `swarm` (single-turn dispatch; if idle without
 *   calling the tool, the slash command was abandoned).
 * - Preserves `teamwork` across idle turns (scoping Q&A) until TTL/maxInjections.
 */
export function clearCoordinatorOnIdle(
  sessionID: string,
  now = Date.now(),
): boolean {
  const meta = coordinatorSessions.get(sessionID);
  if (!meta) return false;
  if (
    meta.role === "boost" ||
    meta.role === "swarm" ||
    isCoordinatorExpired(meta, now)
  ) {
    coordinatorSessions.delete(sessionID);
    return true;
  }
  return false;
}

export function registerReadOnlySession(sessionID: string): void {
  readOnlySessions.set(sessionID, (readOnlySessions.get(sessionID) ?? 0) + 1);
}

export function unregisterReadOnlySession(sessionID: string): void {
  const refs = readOnlySessions.get(sessionID);
  if (refs === undefined) return;
  if (refs <= 1) readOnlySessions.delete(sessionID);
  else readOnlySessions.set(sessionID, refs - 1);
}

export function isReadOnlySession(sessionID: string): boolean {
  return readOnlySessions.has(sessionID);
}

export function getSwarmWorkerMeta(sessionID: string): SwarmWorkerMeta | undefined {
  return swarmWorkerSessions.get(sessionID);
}

export function resetSessionRegistry(): void {
  pendingRuns.clear();
  readOnlySessions.clear();
  swarmWorkerSessions.clear();
  coordinatorSessions.clear();
  idleInFlight.clear();
  workerTurnLimits.clear();
  explorationBudgets.clear();
  generatorInvocations.clear();
  boardOwners.clear();
}

export function registerSwarmWorkerSession(
  sessionID: string,
  boardId: string,
  workerId: string,
  initialSeenSeq = 0,
): void {
  swarmWorkerSessions.set(sessionID, {
    boardId,
    workerId,
    lastSeenSeq: initialSeenSeq,
    parkGuardCount: 0,
  });
}

export function unregisterSwarmWorkerSession(sessionID: string): void {
  swarmWorkerSessions.delete(sessionID);
}

export function getSwarmWorkerSession(
  sessionID: string,
): SwarmWorkerMeta | undefined {
  return swarmWorkerSessions.get(sessionID);
}

function normalizeSwarmWorkerId(workerId: string): string {
  return workerId.trim().replace(/^@+/, "").toLowerCase();
}

export function markSwarmWorkerRead(
  boardId: string,
  workerId: string,
  seq: number,
): void {
  const norm = normalizeSwarmWorkerId(workerId);
  for (const meta of swarmWorkerSessions.values()) {
    if (meta.boardId === boardId && normalizeSwarmWorkerId(meta.workerId) === norm) {
      if (seq > meta.lastSeenSeq) {
        meta.lastSeenSeq = seq;
      }
    }
  }
}

/**
 * Advances a worker's `lastSeenSeq` to `postSeq` after posting its own message,
 * only when the worker was already caught up (`lastSeenSeq === postSeq - 1`),
 * preventing self-notification noise without skipping unread peer posts.
 */
export function advanceSwarmWorkerOnOwnPost(
  boardId: string,
  workerId: string,
  postSeq: number,
): void {
  const norm = normalizeSwarmWorkerId(workerId);
  for (const meta of swarmWorkerSessions.values()) {
    if (
      meta.boardId === boardId &&
      normalizeSwarmWorkerId(meta.workerId) === norm &&
      meta.lastSeenSeq === postSeq - 1
    ) {
      meta.lastSeenSeq = postSeq;
    }
  }
}

export interface ContextHookEventLike {
  readonly sessionID: string;
  readonly messages?: ReadonlyArray<{ role: string; metadata?: Record<string, unknown> }>;
  system: Array<{ type: string; text?: string }>;
  tools: Record<string, unknown>;
}

/**
 * Runtime enforcement hook for `ctx.session.hook("context", ...)`:
 * 1. Strips mutating file-edit tools from read-only worker sessions.
 * 2. Injects live Swarm board-head status into active Swarm worker sessions.
 */
function stripMutatingAndDelegationTools(
  tools: Record<string, unknown>,
  keep?: ReadonlySet<string>,
): void {
  for (const name of Object.keys(tools)) {
    if (keep?.has(name)) continue;
    if (isReadOnlyBlockedTool(name)) {
      delete tools[name];
    }
  }
}

export async function applyContextHook(
  event: ContextHookEventLike,
  storage?: PluginStorage,
  now = Date.now(),
): Promise<void> {
  const messages = event.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user") continue;
    if (typeof message.metadata?.[ORCHESTRA_COMPLETION] === "string") {
      stripMutatingAndDelegationTools(event.tools);
      event.system.push({
        type: "text",
        text: "This is the Orchestra completion turn. Give only the result or actionable blocker from the verified handoff. Do not do the task again or narrate internal work.",
      });
      return;
    }
    break;
  }
  if (pendingRuns.has(event.sessionID)) {
    stripMutatingAndDelegationTools(event.tools);
    event.system.push({ type: "text", text: WAIT_FOR_ORCHESTRA });
    return;
  }
  if (readOnlySessions.has(event.sessionID)) {
    stripMutatingAndDelegationTools(event.tools);
  }

  const genEntry = generatorInvocations.get(event.sessionID);
  if (genEntry) {
    genEntry.count += 1;
    if (genEntry.count >= genEntry.maxInvocations) {
      stripMutatingAndDelegationTools(event.tools);
      event.system.push({
        type: "text",
        text: `[Orchestra Max-Turns Guard] You have reached the maximum generator invocations (${genEntry.maxInvocations}). Emit your final report now without calling more tools.`,
      });
    }
  }

  const expEntry = explorationBudgets.get(event.sessionID);
  if (
    expEntry &&
    !expEntry.warned80 &&
    expEntry.count >= Math.floor(expEntry.maxCalls * 0.8)
  ) {
    expEntry.warned80 = true;
    event.system.push({
      type: "text",
      text: `[Orchestra Exploration Budget] You have used ${expEntry.count}/${expEntry.maxCalls} exploration calls. Synthesize your findings and proceed to implementation or final handoff.`,
    });
  }

  const coordinatorMeta = coordinatorSessions.get(event.sessionID);
  if (coordinatorMeta) {
    if (isCoordinatorExpired(coordinatorMeta, now)) {
      coordinatorSessions.delete(event.sessionID);
    } else {
      if (coordinatorMeta.directive) {
        const keep = new Set<string>([
          coordinatorMeta.role,
          ...(coordinatorMeta.allowedTools ?? []),
        ]);
        stripMutatingAndDelegationTools(event.tools, keep);
      }
      coordinatorMeta.injections += 1;
      event.system.push({
        type: "text",
        text: coordinatorMeta.directive ?? `[Orchestrator Role Reminder (${coordinatorMeta.role})] Delegate to the \`${coordinatorMeta.role}\` tool. ${WAIT_FOR_ORCHESTRA}`,
      });
      if (coordinatorMeta.injections >= coordinatorMeta.maxInjections) {
        coordinatorSessions.delete(event.sessionID);
      }
    }
  }

  const swarmMeta = swarmWorkerSessions.get(event.sessionID);
  if (swarmMeta && storage) {
    try {
      const head = await getBoardHead(storage, swarmMeta.boardId);
      if (head.latestSeq > swarmMeta.lastSeenSeq) {
        event.system.push({
          type: "text",
          text: `[Swarm Board Update] boardId="${swarmMeta.boardId}" now has latestSeq=${head.latestSeq} (totalPosts=${head.totalPosts}, authors=${head.authors.join(", ")}). Call swarm_board_read(boardId="${swarmMeta.boardId}", afterSeq=${swarmMeta.lastSeenSeq}) if you need peer updates.`,
        });
      }
    } catch {
      // Non-fatal board head check
    }
  }
}

export interface IdleHookEventLike {
  readonly sessionID: string;
}

export interface SyntheticDispatcher {
  synthetic(input: {
    sessionID: string;
    text: string;
    resume?: boolean;
  }): Promise<unknown>;
}

/**
 * Runtime park-guard for `ctx.session.hook("experimental.idle", ...)`:
 * Prevents a Swarm worker from going idle prematurely when unread peer
 * messages addressed to it (or "all") exist on the shared board.
 */
export async function applyIdleParkGuardHook(
  event: IdleHookEventLike,
  storage: PluginStorage | undefined,
  dispatcher: SyntheticDispatcher | undefined,
): Promise<boolean> {
  const swarmMeta = swarmWorkerSessions.get(event.sessionID);
  if (!swarmMeta || !storage || !dispatcher) {
    return false;
  }
  if (swarmMeta.parkGuardCount >= MAX_PARK_GUARD_WAKES) {
    return false;
  }
  if (idleInFlight.has(event.sessionID)) {
    return false;
  }

  idleInFlight.add(event.sessionID);
  try {
    const status = await checkPeerWait(
      storage,
      swarmMeta.boardId,
      swarmMeta.workerId,
      swarmMeta.lastSeenSeq,
    );
    if (!status.hasUnreadPeerActivity) {
      return false;
    }

    const formatted = status.unreadForWorker
      .map(
        (p) =>
          `#${p.seq} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`,
      )
      .join("\n");

    await dispatcher.synthetic({
      sessionID: event.sessionID,
      text: `[Swarm Park-Guard] Before finalizing, review these unread peer board messages for ${swarmMeta.workerId} (boardId="${swarmMeta.boardId}"):\n${formatted}\n\nIncorporate any relevant findings or handoffs into your final report.`,
      resume: true,
    });
    swarmMeta.lastSeenSeq = status.latestSeq;
    swarmMeta.parkGuardCount += 1;
    return true;
  } catch {
    return false;
  } finally {
    idleInFlight.delete(event.sessionID);
  }
}
