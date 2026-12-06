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
  registerReadOnlySession,
  registerSwarmWorkerSession,
  registerWorkerTurnLimit,
  unregisterExplorationBudget,
  unregisterReadOnlySession,
  unregisterSwarmWorkerSession,
  unregisterWorkerTurnLimit,
} from "./session-registry.js";

export interface WorkerRuntimeMeta {
  readOnly?: boolean;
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

  let targetSessionID = continueSessionID;
  if (!targetSessionID) {
    // Explicitly resolve and pass the parent session's active model so child sessions
    // never fall back to OpenCode's global default model (which may differ or be unavailable).
    const effectiveModel = await resolveEffectiveModel(
      sessionClient,
      parentID,
      modelOverride,
    );

    // OpenCode ignores `location` when `parentID` is set, so omit `parentID` when targeting a worktree.
    const child = await sessionClient.create({
      ...(location ? { location } : { parentID }),
      title,
      ...(effectiveModel ? { model: effectiveModel } : {}),
    });
    targetSessionID = child.id;
  }

  if (runtimeMeta?.readOnly) {
    registerReadOnlySession(targetSessionID);
  }
  registerWorkerTurnLimit(targetSessionID, 40);
  registerExplorationBudget(targetSessionID, 25);
  if (runtimeMeta?.swarmWorker) {
    registerSwarmWorkerSession(
      targetSessionID,
      runtimeMeta.swarmWorker.boardId,
      runtimeMeta.swarmWorker.workerId,
      runtimeMeta.swarmWorker.initialSeenSeq ?? 0,
    );
  }

  try {
    await sessionClient.prompt({
      sessionID: targetSessionID,
      text: promptText,
    });

    if (signal) {
      if (signal.aborted) {
        await Promise.resolve(sessionClient.interrupt?.({ sessionID: targetSessionID })).catch(() => {});
        throw new Error(`${title} aborted.`);
      }

      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
          void Promise.resolve(sessionClient.interrupt?.({ sessionID: targetSessionID })).catch(() => {});
          reject(new Error(`${title} aborted.`));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });

      const waitPromise = sessionClient.wait({ sessionID: targetSessionID });
      waitPromise.catch(() => {});

      try {
        await Promise.race([waitPromise, abortPromise]);
      } finally {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    } else {
      await sessionClient.wait({ sessionID: targetSessionID });
    }
    throwIfAborted(signal, title);

    const messages = await sessionClient.context({ sessionID: targetSessionID });
    const { text, error } = extractAssistantText(messages);

    if (error) {
      throw new Error(`Worker "${title}" failed: ${error}`);
    }
    if (!text) {
      throw new Error(`Worker "${title}" completed without producing a text report.`);
    }

    return { sessionID: targetSessionID, text };
  } finally {
    if (runtimeMeta?.readOnly) {
      unregisterReadOnlySession(targetSessionID);
    }
    unregisterWorkerTurnLimit(targetSessionID);
    unregisterExplorationBudget(targetSessionID);
    if (runtimeMeta?.swarmWorker) {
      unregisterSwarmWorkerSession(targetSessionID);
    }
  }
}

async function resolveMode(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  requestedMode: BoostMode,
  additionalContext?: string,
): Promise<ResolvedBoostMode> {
  if (requestedMode === "coder" || requestedMode === "investigate") {
    return requestedMode;
  }

  try {
    const res = await sessionClient.generate({
      sessionID,
      prompt: buildClassifyPrompt(task, additionalContext),
    });
    return parseClassifierDecision(res.text, task);
  } catch {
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
    onProgress,
    signal,
  } = options;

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
    { readOnly: isReadOnly },
  );
  childSessionIDs.push(l0Result.sessionID);

  let currentReport = l0Result.text;
  let roundsExecuted = 0;

  // Phase 2b: Iterative Adversarial Improvement Rounds
  for (let round = 1; round <= improvementRounds; round++) {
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
      { readOnly: isReadOnly },
    );
    childSessionIDs.push(impResult.sessionID);
    currentReport = impResult.text;

    if (round < improvementRounds && !hasReportUnresolvedGaps(currentReport)) {
      await onProgress?.(
        `Phase 2/3 (${labelPrefix}): Improvement #${round} report is clean — stopping improvement rounds early.`,
      );
      break;
    }
  }

  // Phase 3: Independent Orchestrator Verification
  let verificationVerdict: "PASS" | "FAIL" | "SKIPPED" = "SKIPPED";
  let verificationNote = "";

  for (let attempt = 0; attempt <= maxExtraVerificationRounds; attempt++) {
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
      { readOnly: mode !== "coder" },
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
    if (attempt < maxExtraVerificationRounds) {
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
        { readOnly: isReadOnly },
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
