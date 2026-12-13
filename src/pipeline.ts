import {
  saveBoostState,
  type BoostRunState,
  type PluginStorage,
} from "./board.js";
import {
  extractConversationContext,
  hasReportUnresolvedGaps,
  mergeAdditionalContext,
} from "./context.js";
import {
  extractAssistantText,
  heuristicClassifyBoostRouting,
  heuristicClassifyTask,
  parseClassifierDecision,
  parseVerificationDecision,
  type BoostMode,
  type BoostRouting,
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

export interface BoostWorktreeClient {
  create(input: {
    projectID: string;
    name?: string;
  }): Promise<{ directory: string; branch?: string }>;
  remove(input: {
    projectID: string;
    directory: string;
    force: boolean;
  }): Promise<void>;
}

export interface BoostPipelineOptions {
  sessionID: string;
  task: string;
  additionalContext?: string;
  continueSessionID?: string;
  mode?: BoostMode;
  routing?: BoostRouting;
  improvementRounds?: number;
  defaultImprovementRounds?: number;
  maxExtraVerificationRounds?: number;
  skipVerification?: boolean;
  useWorktree?: boolean;
  projectID?: string;
  worktree?: BoostWorktreeClient;
  storage?: PluginStorage;
  maxWorkerTurns?: number;
  maxExplorationCalls?: number;
  modelOverride?: ModelRef;
  timeoutMs?: number;
  onProgress?: (status: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface BoostPipelineResult {
  mode: ResolvedBoostMode;
  routing: "solo" | "delegate";
  roundsExecuted: number;
  childSessionIDs: string[];
  report: string;
  verificationVerdict: "PASS" | "FAIL" | "SKIPPED";
  verificationNote: string;
  worktreeDirectory?: string;
  worktreeFallback?: boolean;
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

function resolveRouting(
  requestedRouting: BoostRouting,
  task: string,
  mode: ResolvedBoostMode,
  explicitRounds?: number,
  continueSessionID?: string,
): "solo" | "delegate" {
  if (requestedRouting === "solo") return "solo";
  if (requestedRouting === "delegate") return "delegate";
  if (continueSessionID) return "delegate";
  if (explicitRounds !== undefined && explicitRounds > 0) return "delegate";
  return heuristicClassifyBoostRouting(task, mode);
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
    routing: requestedRouting = "auto",
    improvementRounds,
    defaultImprovementRounds = 1,
    maxExtraVerificationRounds = 1,
    skipVerification = false,
    useWorktree = false,
    projectID: explicitProjectID,
    worktree,
    storage,
    maxWorkerTurns = DEFAULT_MAX_WORKER_TURNS,
    maxExplorationCalls = DEFAULT_MAX_EXPLORATION_CALLS,
    modelOverride,
    timeoutMs,
    onProgress,
    signal,
  } = options;

  const safeMaxExtraRounds = Number.isFinite(maxExtraVerificationRounds)
    ? Math.max(0, Math.min(3, Math.floor(maxExtraVerificationRounds)))
    : 1;
  const baseMaxTurns = Number.isFinite(maxWorkerTurns)
    ? Math.max(5, Math.min(200, Math.floor(maxWorkerTurns)))
    : DEFAULT_MAX_WORKER_TURNS;
  const baseMaxExploration = Number.isFinite(maxExplorationCalls)
    ? Math.max(5, Math.min(200, Math.floor(maxExplorationCalls)))
    : DEFAULT_MAX_EXPLORATION_CALLS;

  if (continueSessionID && modelOverride) {
    await onProgress?.(
      "Note: continueSessionID reuses the existing session, so modelOverride is ignored for Layer 0.",
    );
  }

  const childSessionIDs: string[] = [];
  const boostRunId = `boost-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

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

  const routing = resolveRouting(
    requestedRouting,
    task,
    mode,
    improvementRounds,
    continueSessionID,
  );
  const rawRounds =
    routing === "solo"
      ? 0
      : improvementRounds === undefined
        ? defaultImprovementRounds
        : improvementRounds;
  const safeImprovementRounds = Number.isFinite(rawRounds)
    ? Math.max(0, Math.min(5, Math.floor(rawRounds)))
    : 1;

  const workerMaxTurns =
    routing === "solo" ? Math.min(baseMaxTurns, 20) : baseMaxTurns;
  const workerMaxExploration =
    routing === "solo" ? Math.min(baseMaxExploration, 15) : baseMaxExploration;
  const verifyMaxTurns = Math.min(baseMaxTurns, 20);

  const labelPrefix = mode === "coder" ? "DeepCoder" : "DeepInvestigator";
  const isReadOnly = mode === "investigate";

  const persistMilestone = async (
    status: BoostRunState["status"],
    milestones: BoostRunState["milestones"],
    wtDir?: string,
  ): Promise<void> => {
    if (!storage) return;
    try {
      await saveBoostState(storage, boostRunId, {
        runId: boostRunId,
        mode,
        routing,
        task,
        status,
        ...(wtDir ? { worktreeDirectory: wtDir } : {}),
        milestones,
        updatedAt: Date.now(),
      });
    } catch {
      // Non-fatal storage persistence
    }
  };

  const milestones: BoostRunState["milestones"] = [
    { name: "route", status: "done", summary: `mode=${mode}, routing=${routing}` },
    { name: "layer0", status: "pending" },
    ...(safeImprovementRounds > 0 ? [{ name: "improve", status: "pending" as const }] : []),
    ...(!skipVerification ? [{ name: "verify", status: "pending" as const }] : []),
  ];
  await persistMilestone("running", milestones);

  // Optional worktree isolation for coder runs (investigate runs are already read-only).
  let effectiveProjectID = explicitProjectID;
  let createdWorktree: { directory: string } | undefined;
  let worktreeFallback = false;
  if (useWorktree && !isReadOnly && !continueSessionID) {
    if (worktree && !effectiveProjectID && sessionClient.get) {
      try {
        const parent = await sessionClient.get({ sessionID });
        effectiveProjectID = parent?.projectID;
      } catch {
        // Ignore if session.get fails
      }
    }
    if (worktree && effectiveProjectID) {
      throwIfAborted(signal, "Boost pipeline");
      await onProgress?.("Phase 1b: Provisioning isolated git worktree...");
      try {
        const wt = await worktree.create({
          projectID: effectiveProjectID,
          name: boostRunId,
        });
        createdWorktree = { directory: wt.directory };
      } catch {
        createdWorktree = undefined;
        worktreeFallback = true;
      }
    } else {
      worktreeFallback = true;
    }
  }

  let completedNormally = false;
  try {
    // Phase 2a: Layer 0 Worker
    const l0Idx = milestones.findIndex((m) => m.name === "layer0");
    if (l0Idx >= 0) milestones[l0Idx].status = "in_progress";
    await persistMilestone("running", milestones, createdWorktree?.directory);

    await onProgress?.(
      `Phase 2/3 (${labelPrefix}, ${routing}): Running Layer 0 worker...`,
    );
    const l0Prompt =
      mode === "coder"
        ? buildCoderWorkerL0Prompt(task, effectiveContext)
        : buildInvestigatorWorkerL0Prompt(task, effectiveContext);

    const l0Result = await runIsolatedWorker(
      sessionClient,
      sessionID,
      `Boost ${labelPrefix} L0`,
      l0Prompt,
      modelOverride,
      signal,
      createdWorktree,
      continueSessionID,
      {
        readOnly: isReadOnly,
        timeoutMs,
        maxTurns: workerMaxTurns,
        maxExplorationCalls: workerMaxExploration,
      },
    );
    childSessionIDs.push(l0Result.sessionID);
    if (l0Idx >= 0) {
      milestones[l0Idx].status = "done";
      milestones[l0Idx].summary = `session=${l0Result.sessionID}`;
    }

    let currentReport = l0Result.text;
    let roundsExecuted = 0;

    // Phase 2b: Iterative Adversarial Improvement Rounds
    const impIdx = milestones.findIndex((m) => m.name === "improve");
    if (impIdx >= 0) milestones[impIdx].status = "in_progress";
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
        createdWorktree,
        undefined,
        {
          readOnly: isReadOnly,
          timeoutMs,
          maxTurns: workerMaxTurns,
          maxExplorationCalls: workerMaxExploration,
        },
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
    if (impIdx >= 0) {
      milestones[impIdx].status = "done";
      milestones[impIdx].summary = `rounds=${roundsExecuted}`;
    }

    // Phase 3: Independent Orchestrator Verification
    let verificationVerdict: "PASS" | "FAIL" | "SKIPPED" = "SKIPPED";
    let verificationNote = "";

    const verifyIdx = milestones.findIndex((m) => m.name === "verify");
    if (skipVerification) {
      verificationVerdict = "SKIPPED";
      verificationNote = "Verification skipped by caller.";
    } else if (routing === "solo" && !hasReportUnresolvedGaps(currentReport)) {
      verificationVerdict = "PASS";
      verificationNote = "Solo fast-path: L0 report has no unresolved gaps.";
      if (verifyIdx >= 0) {
        milestones[verifyIdx].status = "done";
        milestones[verifyIdx].summary = "solo-fast-path PASS";
      }
    } else {
      if (verifyIdx >= 0) milestones[verifyIdx].status = "in_progress";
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
          createdWorktree,
          undefined,
          {
            readOnly: mode !== "coder",
            timeoutMs,
            maxTurns: verifyMaxTurns,
            maxExplorationCalls: workerMaxExploration,
          },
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
            createdWorktree,
            undefined,
            {
              readOnly: isReadOnly,
              timeoutMs,
              maxTurns: workerMaxTurns,
              maxExplorationCalls: workerMaxExploration,
            },
          );
          childSessionIDs.push(fixResult.sessionID);
          currentReport = fixResult.text;
        }
      }
      if (verifyIdx >= 0) {
        milestones[verifyIdx].status = verificationVerdict === "FAIL" ? "failed" : "done";
        milestones[verifyIdx].summary = verificationVerdict;
      }
    }

    completedNormally = true;
    await persistMilestone("completed", milestones, createdWorktree?.directory);

    return {
      mode,
      routing,
      roundsExecuted,
      childSessionIDs,
      report: currentReport,
      verificationVerdict,
      verificationNote,
      ...(createdWorktree ? { worktreeDirectory: createdWorktree.directory } : {}),
      ...(worktreeFallback ? { worktreeFallback: true } : {}),
    };
  } catch (err) {
    await persistMilestone("failed", milestones, createdWorktree?.directory);
    throw err;
  } finally {
    if (!completedNormally && createdWorktree && worktree && effectiveProjectID) {
      await worktree
        .remove({
          projectID: effectiveProjectID,
          directory: createdWorktree.directory,
          force: true,
        })
        .catch(() => {});
    }
  }
}
