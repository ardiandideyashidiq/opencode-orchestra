import {
  extractConversationContext,
  hasReportUnresolvedGaps,
  mergeAdditionalContext,
} from "./context.js";
import {
  extractAssistantText,
  heuristicClassifyTask,
  parseClassifierDecision,
  parseVerificationDecision,
  type BoostMode,
  type ModelRef,
  type ResolvedBoostMode,
  type SessionMessageLike,
} from "./parser.js";
import {
  buildClassifyPrompt,
  buildCoderImprovementPrompt,
  buildCoderWorkerL0Prompt,
  buildInvestigatorImprovementPrompt,
  buildInvestigatorWorkerL0Prompt,
  buildOrchestratorVerifyPrompt,
} from "./prompts.js";
import {
  registerExplorationBudget,
  registerMaxGeneratorInvocations,
  registerReadOnlySession,
  registerSwarmWorkerSession,
  registerWorkerTurnLimit,
  unregisterExplorationBudget,
  unregisterMaxGeneratorInvocations,
  unregisterReadOnlySession,
  unregisterSwarmWorkerSession,
  unregisterWorkerTurnLimit,
} from "./session-registry.js";

export const DEFAULT_WORKER_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_WORKER_TURNS = 40;
export const DEFAULT_MAX_EXPLORATION_CALLS = 25;

export function clampTimeoutMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_WORKER_TIMEOUT_MS;
  }
  return Math.max(1000, Math.min(60 * 60 * 1000, Math.floor(value)));
}

/**
 * Races a promise against an AbortSignal and an optional timeout.
 * The underlying promise keeps a no-op catch so a late rejection after
 * timeout/abort never becomes an unhandled rejection.
 */
export async function raceWithTimeout<T>(
  promise: Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number; label?: string },
): Promise<T> {
  const { signal, label = "operation" } = options;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  promise.catch(() => {});
  if (signal?.aborted) {
    throw new Error(`${label} aborted.`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
  });
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(`${label} aborted.`));
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  try {
    return await (abortPromise
      ? Promise.race([promise, timeoutPromise, abortPromise])
      : Promise.race([promise, timeoutPromise]));
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  }
}

export interface WorkerRuntimeMeta {
  readOnly?: boolean;
  timeoutMs?: number;
  maxTurns?: number;
  maxExplorationCalls?: number;
  swarmWorker?: {
    boardId: string;
    workerId: string;
    initialSeenSeq?: number;
  };
}

export interface BoostSessionClient {
  get?(input: { sessionID: string }): Promise<{ model?: ModelRef; projectID?: string }>;
  create(input: {
    parentID?: string;
    title?: string;
    model?: ModelRef;
    location?: { directory: string };
  }): Promise<{ id: string }>;
  prompt(input: { sessionID: string; text: string }): Promise<unknown>;
  wait(input: { sessionID: string }): Promise<void>;
  interrupt?(input: { sessionID: string }): Promise<unknown>;
  context(input: { sessionID: string }): Promise<readonly SessionMessageLike[]>;
  generate(input: { sessionID: string; prompt: string }): Promise<{ text: string }>;
}

export interface BoostPipelineOptions {
  sessionID: string;
  task: string;
  additionalContext?: string;
  continueSessionID?: string;
  mode?: BoostMode;
  improvementRounds?: number;
  maxExtraVerificationRounds?: number;
  modelOverride?: ModelRef;
  timeoutMs?: number;
  onProgress?: (status: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface BoostPipelineResult {
  mode: ResolvedBoostMode;
  roundsExecuted: number;
  childSessionIDs: string[];
  report: string;
  verificationVerdict: "PASS" | "FAIL" | "SKIPPED";
  verificationNote: string;
}

export function throwIfAborted(signal?: AbortSignal, label = "Boost pipeline"): void {
  if (signal?.aborted) {
    throw new Error(`${label} aborted.`);
  }
}

async function resolveEffectiveModel(
  sessionClient: BoostSessionClient,
  parentID: string,
  modelOverride?: ModelRef,
): Promise<ModelRef | undefined> {
  if (modelOverride) {
    return modelOverride;
  }
  if (!sessionClient.get) {
    return undefined;
  }
  try {
    const parent = await sessionClient.get({ sessionID: parentID });
    return parent?.model;
  } catch {
    return undefined;
  }
}

export async function runIsolatedWorker(
  sessionClient: BoostSessionClient,
  parentID: string,
  title: string,
  promptText: string,
  modelOverride?: ModelRef,
  signal?: AbortSignal,
  location?: { directory: string },
  continueSessionID?: string,
  runtimeMeta?: WorkerRuntimeMeta,
): Promise<{ sessionID: string; text: string }> {
  throwIfAborted(signal, title);
  const timeoutMs = clampTimeoutMs(runtimeMeta?.timeoutMs);
  const maxTurns = runtimeMeta?.maxTurns ?? DEFAULT_MAX_WORKER_TURNS;
  const maxExploration = runtimeMeta?.maxExplorationCalls ?? DEFAULT_MAX_EXPLORATION_CALLS;
  // One deadline covering prompt+wait: on abort/timeout we interrupt the
  // worker session so a hung worker cannot pin the coordinator forever.
  const deadline = new AbortController();
  const onExternalAbort = () => deadline.abort();
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, timeoutMs);
  const asTimeoutOrOriginal = (err: unknown): unknown =>
    timedOut && !signal?.aborted
      ? new Error(`${title} timed out after ${timeoutMs}ms.`)
      : err;

  let targetSessionID = continueSessionID;
  try {
    if (!targetSessionID) {
      // Explicitly resolve and pass the parent session's active model so child sessions
      // never fall back to OpenCode's global default model (which may differ or be unavailable).
      const effectiveModel = await resolveEffectiveModel(
        sessionClient,
        parentID,
        modelOverride,
      );

      // OpenCode ignores `location` when `parentID` is set, so omit `parentID` when targeting a worktree.
      const child = await raceWithTimeout(
        sessionClient.create({
          ...(location ? { location } : { parentID }),
          title,
          ...(effectiveModel ? { model: effectiveModel } : {}),
        }),
        { signal: deadline.signal, timeoutMs, label: `${title} create` },
      );
      targetSessionID = child.id;
    }

    if (runtimeMeta?.readOnly) {
      registerReadOnlySession(targetSessionID);
    }
    registerWorkerTurnLimit(targetSessionID!, maxTurns);
    registerExplorationBudget(targetSessionID!, maxExploration);
    registerMaxGeneratorInvocations(targetSessionID!, maxTurns);
    if (runtimeMeta?.swarmWorker) {
      registerSwarmWorkerSession(
        targetSessionID!,
        runtimeMeta.swarmWorker.boardId,
        runtimeMeta.swarmWorker.workerId,
        runtimeMeta.swarmWorker.initialSeenSeq ?? 0,
      );
    }

    await raceWithTimeout(
      sessionClient.prompt({ sessionID: targetSessionID!, text: promptText }),
      { signal: deadline.signal, timeoutMs, label: `${title} prompt` },
    ).catch(async (err) => {
      await Promise.resolve(sessionClient.interrupt?.({ sessionID: targetSessionID! })).catch(() => {});
      throw asTimeoutOrOriginal(err);
    });

    try {
      await raceWithTimeout(sessionClient.wait({ sessionID: targetSessionID! }), {
        signal: deadline.signal,
        timeoutMs,
        label: title,
      });
    } catch (err) {
      await Promise.resolve(sessionClient.interrupt?.({ sessionID: targetSessionID! })).catch(() => {});
      throw asTimeoutOrOriginal(err);
    }
    throwIfAborted(signal, title);
    if (deadline.signal.aborted) {
      throw new Error(`${title} timed out after ${timeoutMs}ms.`);
    }

    const messages = await raceWithTimeout(
      sessionClient.context({ sessionID: targetSessionID! }),
      { signal: deadline.signal, timeoutMs, label: `${title} context` },
    ).catch((err) => {
      throw asTimeoutOrOriginal(err);
    });
    const { text, error } = extractAssistantText(messages);

    if (error) {
      throw new Error(`Worker "${title}" failed: ${error}`);
    }
    if (!text) {
      throw new Error(`Worker "${title}" completed without producing a text report.`);
    }

    return { sessionID: targetSessionID!, text };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onExternalAbort);
    if (targetSessionID) {
      if (runtimeMeta?.readOnly) {
        unregisterReadOnlySession(targetSessionID!);
      }
      unregisterWorkerTurnLimit(targetSessionID!);
      unregisterExplorationBudget(targetSessionID!);
      unregisterMaxGeneratorInvocations(targetSessionID!);
      if (runtimeMeta?.swarmWorker) {
        unregisterSwarmWorkerSession(targetSessionID!);
      }
    }
  }
}

async function resolveMode(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  requestedMode: BoostMode,
  additionalContext?: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ResolvedBoostMode> {
  if (requestedMode === "coder" || requestedMode === "investigate") {
    return requestedMode;
  }

  try {
    const res = await raceWithTimeout(
      sessionClient.generate({
        sessionID,
        prompt: buildClassifyPrompt(task, additionalContext),
      }),
      { signal, timeoutMs, label: "Boost mode classification" },
    );
    return parseClassifierDecision(res.text, task);
  } catch {
    if (signal?.aborted) throw new Error("Boost pipeline aborted.");
    return heuristicClassifyTask(task);
  }
}

export async function runBoostPipeline(
  sessionClient: BoostSessionClient,
  options: BoostPipelineOptions,
): Promise<BoostPipelineResult> {
  const {
    sessionID,
    task,
    additionalContext,
    continueSessionID,
    mode: requestedMode = "auto",
    improvementRounds = 1,
    maxExtraVerificationRounds = 1,
    modelOverride,
    timeoutMs,
    onProgress,
    signal,
  } = options;

  const safeImprovementRounds = Number.isFinite(improvementRounds)
    ? Math.max(0, Math.min(5, Math.floor(improvementRounds)))
    : 1;
  const safeMaxExtraRounds = Number.isFinite(maxExtraVerificationRounds)
    ? Math.max(0, Math.min(3, Math.floor(maxExtraVerificationRounds)))
    : 1;
  if (continueSessionID && modelOverride) {
    await onProgress?.(
      "Note: continueSessionID reuses the existing session, so modelOverride is ignored for Layer 0.",
    );
  }

  const childSessionIDs: string[] = [];

  throwIfAborted(signal, "Boost pipeline");
  const parentContext = await extractConversationContext(
    sessionClient,
    sessionID,
  );
  const effectiveContext = mergeAdditionalContext(
    additionalContext,
    parentContext,
  );

  await onProgress?.("Phase 1/3: Formulating strategy & routing mode...");
  const mode = await resolveMode(
    sessionClient,
    sessionID,
    task,
    requestedMode,
    effectiveContext,
    signal,
    timeoutMs,
  );
  throwIfAborted(signal, "Boost pipeline");

  const labelPrefix = mode === "coder" ? "DeepCoder" : "DeepInvestigator";

  // Phase 2a: Layer 0 Worker
  await onProgress?.(`Phase 2/3 (${labelPrefix}): Running Layer 0 worker...`);
  const l0Prompt =
    mode === "coder"
      ? buildCoderWorkerL0Prompt(task, effectiveContext)
      : buildInvestigatorWorkerL0Prompt(task, effectiveContext);

  const isReadOnly = mode === "investigate";
  const l0Result = await runIsolatedWorker(
    sessionClient,
    sessionID,
    `Boost ${labelPrefix} L0`,
    l0Prompt,
    modelOverride,
    signal,
    undefined,
    continueSessionID,
    { readOnly: isReadOnly, timeoutMs },
  );
  childSessionIDs.push(l0Result.sessionID);

  let currentReport = l0Result.text;
  let roundsExecuted = 0;

  // Phase 2b: Iterative Adversarial Improvement Rounds
  for (let round = 1; round <= safeImprovementRounds; round++) {
    roundsExecuted++;
    await onProgress?.(
      `Phase 2/3 (${labelPrefix}): Running Improvement Worker #${round}...`,
    );

    const impPrompt =
      mode === "coder"
        ? buildCoderImprovementPrompt(task, currentReport, round, effectiveContext)
        : buildInvestigatorImprovementPrompt(
            task,
            currentReport,
            round,
            effectiveContext,
          );

    const impResult = await runIsolatedWorker(
      sessionClient,
      sessionID,
      `Boost ${labelPrefix} Improvement #${round}`,
      impPrompt,
      modelOverride,
      signal,
      undefined,
      undefined,
      { readOnly: isReadOnly, timeoutMs },
    );
    childSessionIDs.push(impResult.sessionID);
    currentReport = impResult.text;

    if (round < safeImprovementRounds && !hasReportUnresolvedGaps(currentReport)) {
      await onProgress?.(
        `Phase 2/3 (${labelPrefix}): Improvement #${round} report is clean — stopping improvement rounds early.`,
      );
      break;
    }
  }

  // Phase 3: Independent Orchestrator Verification
  let verificationVerdict: "PASS" | "FAIL" | "SKIPPED" = "SKIPPED";
  let verificationNote = "";

  for (let attempt = 0; attempt <= safeMaxExtraRounds; attempt++) {
    await onProgress?.(
      `Phase 3/3 (${labelPrefix}): Independent orchestrator spot-check...`,
    );

    const verifyResult = await runIsolatedWorker(
      sessionClient,
      sessionID,
      `Boost Orchestrator Verify #${attempt + 1}`,
      buildOrchestratorVerifyPrompt(task, mode, currentReport, effectiveContext),
      modelOverride,
      signal,
      undefined,
      undefined,
      { readOnly: mode !== "coder", timeoutMs },
    );
    childSessionIDs.push(verifyResult.sessionID);

    const decision = parseVerificationDecision(verifyResult.text);
    verificationNote = decision.reason;

    const reportHasUnresolvedGaps = hasReportUnresolvedGaps(currentReport);
    if (decision.passed && !reportHasUnresolvedGaps) {
      verificationVerdict = "PASS";
      break;
    }

    verificationVerdict = "FAIL";
    if (attempt < safeMaxExtraRounds) {
      roundsExecuted++;
      const fixRound = roundsExecuted;
      const feedbackReason = !decision.passed
        ? decision.reason
        : `${decision.reason}\n\nWorker report still contains unresolved gaps (e.g., Fatal/Critical/Blocking issues, Shallow Verification, Remaining Questions & Gaps, or a FAIL verdict).`;
      await onProgress?.(
        `Phase 3/3 (${labelPrefix}): Spot-check found gaps; running targeted Improvement Worker #${fixRound}...`,
      );
      const impPrompt =
        mode === "coder"
          ? buildCoderImprovementPrompt(
              task,
              currentReport,
              fixRound,
              effectiveContext,
              feedbackReason,
            )
          : buildInvestigatorImprovementPrompt(
              task,
              currentReport,
              fixRound,
              effectiveContext,
              feedbackReason,
            );

      const fixResult = await runIsolatedWorker(
        sessionClient,
        sessionID,
        `Boost ${labelPrefix} Fix #${fixRound}`,
        impPrompt,
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: isReadOnly, timeoutMs },
      );
      childSessionIDs.push(fixResult.sessionID);
      currentReport = fixResult.text;
    }
  }

  return {
    mode,
    roundsExecuted,
    childSessionIDs,
    report: currentReport,
    verificationVerdict,
    verificationNote,
  };
}
