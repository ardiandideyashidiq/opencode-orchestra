import {
  postToBoard,
  readBoard,
  setSwarmGoal,
  upsertSwarmTask,
  type PluginStorage,
} from "./board.js";
import {
  extractConversationContext,
  mergeAdditionalContext,
} from "./context.js";
import {
  heuristicClassifySwarm,
  parseSwarmClassifierDecision,
  parseSwarmSlices,
  type ModelRef,
  type ResolvedSwarmMode,
  type SwarmMode,
} from "./parser.js";
import {
  raceWithTimeout,
  runIsolatedWorker,
  throwIfAborted,
  type BoostSessionClient,
} from "./pipeline.js";
import { escapePromptTags } from "./prompts.js";
import { registerBoardOwner } from "./session-registry.js";

export interface SwarmWorktreeClient {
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

export interface SwarmPipelineOptions {
  sessionID: string;
  task: string;
  additionalContext?: string;
  mode?: SwarmMode;
  workers?: number;
  useWorktree?: boolean;
  projectID?: string;
  storage?: PluginStorage;
  worktree?: SwarmWorktreeClient;
  modelOverride?: ModelRef;
  timeoutMs?: number;
  onProgress?: (status: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface SwarmWorkerRecord {
  id: string;
  slice: string;
  status: "completed" | "failed";
  sessionID?: string;
  worktreeDirectory?: string;
  worktreeFallback?: boolean;
  output?: string;
  error?: string;
}

export interface SwarmPipelineResult {
  boardId: string;
  boardPostsCount: number;
  worktreesUsed: number;
  mode: ResolvedSwarmMode;
  workerCount: number;
  succeededWorkers: number;
  failedWorkers: number;
  childSessionIDs: string[];
  blackboard: string;
  report: string;
}

export function buildSwarmClassifyPrompt(task: string): string {
  return [
    "Classify the following task into exactly one Swarm orchestration mode:",
    "- `fanout`: single-stage parallel Swarm Orchestrator (partition task across parallel workers and synthesize).",
    "- `pipeline`: multi-stage Pipeline Conductor (Stage 1 parallel Generate/Explore -> Stage 2 parallel Critique/Verify -> Stage 3 Synthesis).",
    "",
    "Reply with ONLY one word: `fanout` or `pipeline`.",
    "",
    `<task>\n${escapePromptTags(task)}\n</task>`,
  ].join("\n");
}

function renderSwarmContextBlock(additionalContext?: string): string {
  const trimmed = additionalContext?.trim();
  if (!trimmed) return "";
  return `\n\n<additional_context>\n${escapePromptTags(trimmed)}\n</additional_context>`;
}

export function truncatePromptText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(truncated at ${maxChars} chars)`;
}

export const MAX_SWARM_WORKER_OUTPUT_CHARS = 12000;
export const MAX_SWARM_BOARD_LOG_CHARS = 20000;

export function buildSwarmSlicePlannerPrompt(
  task: string,
  workerCount: number,
  additionalContext?: string,
): string {
  return [
    `Partition the following objective into exactly ${workerCount} distinct, non-overlapping focus slices for parallel Swarm Workers.`,
    "Each slice should cover a clear aspect (e.g., subsystem, perspective, risk area, or verification angle).",
    `Output ONLY a numbered list of ${workerCount} concise one-line slice descriptions.`,
    "",
    `<objective>\n${escapePromptTags(task)}\n</objective>${renderSwarmContextBlock(additionalContext)}`,
  ].join("\n");
}

export function buildSwarmWorkerPrompt(
  task: string,
  workerId: string,
  slice: string,
  stageLabel: string,
  boardId?: string,
  additionalContext?: string,
  sharedWorkspaceReadOnly?: boolean,
): string {
  const boardSection = boardId
    ? `\n\n## Shared Message Board & Tasks\nYou have access to \`swarm_board_head\`, \`swarm_board_read\`, \`swarm_wait_check\`, \`swarm_board_post\`, and \`swarm_task\` for \`boardId="${boardId}"\`.\n- Call \`swarm_board_head\` or \`swarm_board_read\` (with \`workerId="${workerId}"\`, optional \`channel\`) at the start/mid-run to check peer updates.\n- Post important discoveries, blockers, or handoffs via \`swarm_board_post\` (with \`author="${workerId}"\`, optional \`replyTo\` \`#seq\`, \`channel\`, and \`@worker-N\` mentions to tag peers).\n- Update your seeded task via \`swarm_task\` (\`op="update"\`, \`id="${workerId}"\`, \`status="done"|"failed"|"blocked"\`, \`summary="..."\`).\n- Before finishing, call \`swarm_wait_check\` (with \`workerId="${workerId}"\`) to ensure no unread peer handoff was missed.`
    : "";

  const readOnlySection = sharedWorkspaceReadOnly
    ? "\n\n> [!IMPORTANT] You are running in a shared workspace without an isolated worktree. Do NOT modify any files; report findings only."
    : "";
  return `You are **Swarm Worker (${workerId})** in stage **${stageLabel}**.${readOnlySection}
A Synthesizer agent will later review all workers' contributions and consolidate the best elements.

<objective>
${escapePromptTags(task)}
</objective>${renderSwarmContextBlock(additionalContext)}

<assigned_slice>
${escapePromptTags(slice)}
</assigned_slice>${boardSection}

## Rules
1. Focus deeply on your <assigned_slice> without duplicating unrelated areas.
2. Ground every claim in actual workspace files, line numbers, symbols, or command output.
3. Produce a crisp, self-contained report with:
   - **Key Findings / Deliverables**
   - **Evidence & Citations**
   - **Risks / Open Questions for Synthesizer**`;
}

export function buildSwarmCritiqueWorkerPrompt(
  task: string,
  blackboard: string,
  stage1Outputs: string,
  additionalContext?: string,
): string {
  return `You are the **Swarm Verification & Critique Worker** (Stage 2 of Pipeline Conductor).
Review the Stage 1 Swarm Blackboard and worker outputs below.

<objective>
${escapePromptTags(task)}
</objective>${renderSwarmContextBlock(additionalContext)}

<swarm_blackboard>
${escapePromptTags(blackboard)}
</swarm_blackboard>

<stage1_outputs>
${escapePromptTags(stage1Outputs)}
</stage1_outputs>

## Rules
1. Cross-check claims across workers for contradictions, blind spots, or unverified assumptions.
2. Spot-check critical file paths, symbols, or behaviors directly in the workspace.
3. Report:
   - **Verified Agreements**
   - **Contradictions & Corrections**
   - **Missing Coverage / Risks**`;
}

export function buildSwarmSentinelPrompt(
  task: string,
  blackboard: string,
  stage1Outputs: string,
  additionalContext?: string,
): string {
  return `You are the **Swarm Sentinel & Gap Auditor** (Stage 2 of Pipeline Conductor).
Audit the Stage 1 worker outputs for silent omissions, unverified claims, and integration risks across slices.

<objective>
${escapePromptTags(task)}
</objective>${renderSwarmContextBlock(additionalContext)}

<swarm_blackboard>
${escapePromptTags(blackboard)}
</swarm_blackboard>

<stage1_outputs>
${escapePromptTags(stage1Outputs)}
</stage1_outputs>

## Rules
1. Check whether every requirement in <objective> is covered across the union of slices.
2. Flag any unverified claim, failed worker coverage gap, or cross-slice conflict.
3. Provide a concise **Sentinel Audit** (Coverage Gaps, Risk Flags, Required Synthesizer Callouts).`;
}

export function buildSwarmSynthesizerPrompt(
  task: string,
  mode: ResolvedSwarmMode,
  blackboard: string,
  workerOutputs: string,
  critiqueReport?: string,
  additionalContext?: string,
): string {
  const critiqueSection = critiqueReport
    ? `\n\n<stage2_critique>\n${escapePromptTags(critiqueReport)}\n</stage2_critique>`
    : "";

  return `You are the **Swarm Synthesizer** (${mode === "pipeline" ? "Pipeline Conductor" : "Swarm Orchestrator"}).
Consolidate all parallel workers' contributions into a single authoritative final response.

<objective>
${escapePromptTags(task)}
</objective>${renderSwarmContextBlock(additionalContext)}

<swarm_blackboard>
${escapePromptTags(blackboard)}
</swarm_blackboard>

<worker_outputs>
${escapePromptTags(workerOutputs)}
</worker_outputs>${critiqueSection}

## Instructions
1. Synthesize the strongest, verified elements from every worker into a cohesive, non-redundant answer.
2. Resolve any contradictions explicitly (preferring evidence-backed findings).
3. If any worker failed (noted in the blackboard), acknowledge the coverage gap honestly.
4. End with a clear, actionable summary directly answering <objective>.`;
}

export function renderSwarmBlackboard(
  task: string,
  mode: ResolvedSwarmMode,
  records: readonly SwarmWorkerRecord[],
  stage2Status?: string,
): string {
  const lines = [
    `# Swarm Blackboard`,
    "",
    `- **Objective**: ${task}`,
    `- **Orchestration**: \`${mode === "pipeline" ? "Pipeline Conductor" : "Swarm Orchestrator"}\``,
    `- **Workers**: ${records.filter((r) => r.status === "completed").length}/${records.length} succeeded`,
    "",
    "## Worker Status",
    ...records.map(
      (r) =>
        `- **${r.id}** [\`${r.status}\`]: ${r.slice}${r.worktreeFallback ? " _(shared workspace fallback)_" : ""}${r.error ? ` — _Error: ${r.error}_` : ""}`,
    ),
  ];

  if (stage2Status) {
    lines.push("", "## Stage 2 (Critique / Verification)", `- ${stage2Status}`);
  }

  return lines.join("\n");
}

async function resolveSwarmMode(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  requestedMode: SwarmMode,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ResolvedSwarmMode> {
  if (requestedMode === "fanout" || requestedMode === "pipeline") {
    return requestedMode;
  }

  try {
    const res = await raceWithTimeout(
      sessionClient.generate({
        sessionID,
        prompt: buildSwarmClassifyPrompt(task),
      }),
      { signal, timeoutMs, label: "Swarm mode classification" },
    );
    return parseSwarmClassifierDecision(res.text, task);
  } catch {
    if (signal?.aborted) throw new Error("Swarm pipeline aborted.");
    return heuristicClassifySwarm(task);
  }
}

async function planSwarmSlices(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  workerCount: number,
  additionalContext?: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<string[]> {
  try {
    const res = await raceWithTimeout(
      sessionClient.generate({
        sessionID,
        prompt: buildSwarmSlicePlannerPrompt(task, workerCount, additionalContext),
      }),
      { signal, timeoutMs, label: "Swarm slice planning" },
    );
    return parseSwarmSlices(res.text, workerCount, task);
  } catch {
    if (signal?.aborted) throw new Error("Swarm pipeline aborted.");
    return parseSwarmSlices("", workerCount, task);
  }
}

export async function runSwarmPipeline(
  sessionClient: BoostSessionClient,
  options: SwarmPipelineOptions,
): Promise<SwarmPipelineResult> {
  const {
    sessionID,
    task,
    additionalContext,
    mode: requestedMode = "auto",
    workers = 3,
    useWorktree = false,
    projectID: explicitProjectID,
    storage,
    worktree,
    modelOverride,
    timeoutMs,
    onProgress,
    signal,
  } = options;

  const safeWorkers = Number.isFinite(workers) ? Math.floor(workers) : 3;
  const workerCount = Math.max(2, Math.min(6, safeWorkers));
  const childSessionIDs: string[] = [];
  const boardId = `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  registerBoardOwner(boardId, sessionID);

  throwIfAborted(signal, "Swarm pipeline");
  const parentContext = await extractConversationContext(
    sessionClient,
    sessionID,
  );
  const effectiveContext = mergeAdditionalContext(
    additionalContext,
    parentContext,
  );

  await onProgress?.("Swarm Phase 1: Selecting orchestration mode & partitioning slices...");
  const mode = await resolveSwarmMode(
    sessionClient,
    sessionID,
    task,
    requestedMode,
    signal,
    timeoutMs,
  );
  throwIfAborted(signal, "Swarm pipeline");

  const slices = await planSwarmSlices(
    sessionClient,
    sessionID,
    task,
    workerCount,
    effectiveContext,
    signal,
    timeoutMs,
  );
  throwIfAborted(signal, "Swarm pipeline");

  let seedSeq = 0;
  if (storage) {
    try {
      await setSwarmGoal(storage, boardId, task);
      for (let i = 0; i < slices.length; i++) {
        await upsertSwarmTask(storage, boardId, {
          id: `worker-${i + 1}`,
          title: slices[i],
          assignee: `worker-${i + 1}`,
          status: "in_progress",
        });
      }
      const seedPost = await postToBoard(storage, boardId, {
        author: "coordinator",
        to: "all",
        message: `Mission (${mode}): ${task}\nSlices:\n${slices.map((s, i) => `${i + 1}. worker-${i + 1}: ${s}`).join("\n")}`,
      });
      seedSeq = seedPost.seq;
    } catch {
      // Non-fatal board seed error
    }
  }

  let effectiveProjectID = explicitProjectID;
  if (useWorktree && worktree && !effectiveProjectID && sessionClient.get) {
    try {
      const parent = await sessionClient.get({ sessionID });
      effectiveProjectID = parent?.projectID;
    } catch {
      // Ignore if session.get fails
    }
  }

  const createdWorktrees: Array<{ directory: string } | undefined> = slices.map(
    () => undefined,
  );
  const worktreeFallbacks: boolean[] = slices.map(() => false);
  let worktreesUsed = 0;
  let completedNormally = false;

  try {
    if (useWorktree && worktree && effectiveProjectID) {
      throwIfAborted(signal, "Swarm pipeline");
      await onProgress?.(
        `Swarm Phase 1b: Provisioning ${workerCount} isolated git worktrees...`,
      );
      await Promise.all(
        slices.map(async (_, idx) => {
          try {
            const wt = await worktree.create({
              projectID: effectiveProjectID!,
              name: `${boardId}-w${idx + 1}`,
            });
            createdWorktrees[idx] = { directory: wt.directory };
            worktreesUsed++;
          } catch {
            // Gracefully fall back to shared workspace if worktree creation fails
            createdWorktrees[idx] = undefined;
            worktreeFallbacks[idx] = true;
          }
        }),
      );
      throwIfAborted(signal, "Swarm pipeline");
    } else if (useWorktree) {
      worktreeFallbacks.fill(true);
    }

    await onProgress?.(
      `Swarm Stage 1: Running ${workerCount} parallel Swarm Workers...`,
    );

    const settled = await Promise.allSettled(
      slices.map((slice, idx) => {
        // Enforce read-only whenever workers share the workspace (either
        // --worktree was not requested or worktree creation fell back) so
        // parallel workers cannot clobber each other's edits.
        const sharedReadOnly = !useWorktree || Boolean(worktreeFallbacks[idx]);
        return runIsolatedWorker(
          sessionClient,
          sessionID,
          `Swarm Worker #${idx + 1}`,
          buildSwarmWorkerPrompt(
            task,
            `worker-${idx + 1}`,
            slice,
            mode === "pipeline" ? "Stage 1 (Generate/Explore)" : "Parallel Fan-Out",
            storage ? boardId : undefined,
            effectiveContext,
            sharedReadOnly,
          ),
          modelOverride,
          signal,
          createdWorktrees[idx],
          undefined,
          {
            ...(sharedReadOnly ? { readOnly: true } : {}),
            timeoutMs,
            ...(storage
              ? {
                  swarmWorker: {
                    boardId,
                    workerId: `worker-${idx + 1}`,
                    initialSeenSeq: seedSeq,
                  },
                }
              : {}),
          },
        );
      }),
    );
    throwIfAborted(signal, "Swarm pipeline");

    const records: SwarmWorkerRecord[] = settled.map((res, idx) => {
      const id = `worker-${idx + 1}`;
      const slice = slices[idx];
      const wtDir = createdWorktrees[idx]?.directory;
      const wtFallback = worktreeFallbacks[idx];
      if (res.status === "fulfilled") {
        childSessionIDs.push(res.value.sessionID);
        return {
          id,
          slice,
          status: "completed",
          sessionID: res.value.sessionID,
          ...(wtDir ? { worktreeDirectory: wtDir } : {}),
          ...(wtFallback ? { worktreeFallback: true } : {}),
          output: res.value.text,
        };
      }
      return {
        id,
        slice,
        status: "failed",
        ...(wtDir ? { worktreeDirectory: wtDir } : {}),
        ...(wtFallback ? { worktreeFallback: true } : {}),
        error: res.reason instanceof Error ? res.reason.message : String(res.reason),
      };
    });

    const succeeded = records.filter((r) => r.status === "completed");
    const failed = records.filter((r) => r.status === "failed");

    if (storage) {
      await Promise.allSettled(
        records.map((r) =>
          upsertSwarmTask(storage, boardId, {
            id: r.id,
            status: r.status === "completed" ? "done" : "failed",
            ...(r.error ? { summary: r.error } : {}),
          }),
        ),
      ).catch(() => {});
    }

    if (succeeded.length === 0) {
      throw new Error(
        `All ${workerCount} Swarm Workers failed: ${failed.map((f) => `${f.id}: ${f.error}`).join("; ")}`,
      );
    }

    const workerOutputsText = succeeded
      .map(
        (r) =>
          `<worker id="${r.id}" slice="${escapePromptTags(r.slice)}">\n${escapePromptTags(truncatePromptText(r.output ?? "", MAX_SWARM_WORKER_OUTPUT_CHARS))}\n</worker>`,
      )
      .join("\n\n");

    let boardPostsCount = 0;
    let boardLogSection = "";
    if (storage) {
      try {
        const posts = await readBoard(storage, boardId, 0);
        boardPostsCount = posts.length;
        if (posts.length > 0) {
          boardLogSection =
            "\n\n<shared_board_log>\n" +
            truncatePromptText(
              posts
                .map(
                  (p) =>
                    `#${p.seq}${p.replyTo ? ` (replyTo=#${p.replyTo})` : ""} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`,
                )
                .join("\n"),
              MAX_SWARM_BOARD_LOG_CHARS,
            ) +
            "\n</shared_board_log>";
        }
      } catch {
        // Non-fatal board read error
      }
    }

    let critiqueReport: string | undefined;
    let stage2Status: string | undefined;

    if (mode === "pipeline") {
      const stage1Blackboard = renderSwarmBlackboard(task, mode, records);
      await onProgress?.(
        "Swarm Stage 2 (Pipeline Conductor): Running Verification & Critique + Sentinel Audit in parallel...",
      );
      const [critiqueSettled, sentinelSettled] = await Promise.allSettled([
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Swarm Pipeline Critique",
          buildSwarmCritiqueWorkerPrompt(
            task,
            stage1Blackboard,
            workerOutputsText + boardLogSection,
            effectiveContext,
          ),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs },
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Swarm Pipeline Sentinel",
          buildSwarmSentinelPrompt(
            task,
            stage1Blackboard,
            workerOutputsText + boardLogSection,
            effectiveContext,
          ),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs },
        ),
      ]);
      if (signal?.aborted) {
        throw new Error("Swarm pipeline aborted.");
      }

      const stage2Parts: string[] = [];
      const stage2Labels: string[] = [];

      if (critiqueSettled.status === "fulfilled") {
        childSessionIDs.push(critiqueSettled.value.sessionID);
        stage2Parts.push(`## Verification & Critique\n${critiqueSettled.value.text}`);
        stage2Labels.push(`Critique (${critiqueSettled.value.sessionID})`);
      } else {
        const msg =
          critiqueSettled.reason instanceof Error
            ? critiqueSettled.reason.message
            : String(critiqueSettled.reason);
        stage2Labels.push(`Critique failed: ${msg}`);
      }

      if (sentinelSettled.status === "fulfilled") {
        childSessionIDs.push(sentinelSettled.value.sessionID);
        stage2Parts.push(`## Sentinel & Gap Audit\n${sentinelSettled.value.text}`);
        stage2Labels.push(`Sentinel (${sentinelSettled.value.sessionID})`);
      } else {
        const msg =
          sentinelSettled.reason instanceof Error
            ? sentinelSettled.reason.message
            : String(sentinelSettled.reason);
        stage2Labels.push(`Sentinel failed: ${msg}`);
      }

      if (stage2Parts.length > 0) {
        critiqueReport = stage2Parts.join("\n\n");
        stage2Status = `Completed: ${stage2Labels.join(", ")}`;
      } else {
        stage2Status = `Failed (continuing to Synthesizer): ${stage2Labels.join("; ")}`;
      }
    }

    const finalBlackboard = renderSwarmBlackboard(
      task,
      mode,
      records,
      stage2Status,
    );

    await onProgress?.("Swarm Final Stage: Consolidating results via Synthesizer...");
    const synthRes = await runIsolatedWorker(
      sessionClient,
      sessionID,
      "Swarm Synthesizer",
      buildSwarmSynthesizerPrompt(
        task,
        mode,
        finalBlackboard,
        workerOutputsText + boardLogSection,
        critiqueReport,
        effectiveContext,
      ),
      modelOverride,
      signal,
      undefined,
      undefined,
      { readOnly: true, timeoutMs },
    );
    childSessionIDs.push(synthRes.sessionID);

    completedNormally = true;
    const preservedWorktrees = records.filter((r) => r.worktreeDirectory);
    const worktreeNote =
      preservedWorktrees.length > 0
        ? `\n\n### Preserved Worker Worktrees (Review & Merge Before Cleanup)\n${preservedWorktrees.map((r) => `- ${r.id}: \`${r.worktreeDirectory}\``).join("\n")}`
        : "";
    return {
      boardId,
      boardPostsCount,
      worktreesUsed,
      mode,
      workerCount,
      succeededWorkers: succeeded.length,
      failedWorkers: failed.length,
      childSessionIDs,
      blackboard: finalBlackboard,
      report: synthRes.text + worktreeNote,
    };
  } finally {
    if (!completedNormally && worktree && effectiveProjectID && worktreesUsed > 0) {
      await Promise.allSettled(
        createdWorktrees
          .filter((wt): wt is { directory: string } => Boolean(wt))
          .map((wt) =>
            worktree.remove({
              projectID: effectiveProjectID!,
              directory: wt.directory,
              force: true,
            }),
          ),
      );
    }
  }
}
