import {
  postToBoard,
  readBoard,
  type PluginStorage,
} from "./board.js";
import {
  heuristicClassifySwarm,
  parseSwarmClassifierDecision,
  parseSwarmSlices,
  type ModelRef,
  type ResolvedSwarmMode,
  type SwarmMode,
} from "./parser.js";
import {
  runIsolatedWorker,
  throwIfAborted,
  type BoostSessionClient,
} from "./pipeline.js";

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
  mode?: SwarmMode;
  workers?: number;
  useWorktree?: boolean;
  projectID?: string;
  storage?: PluginStorage;
  worktree?: SwarmWorktreeClient;
  modelOverride?: ModelRef;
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
    `<task>\n${task}\n</task>`,
  ].join("\n");
}

export function buildSwarmSlicePlannerPrompt(
  task: string,
  workerCount: number,
): string {
  return [
    `Partition the following objective into exactly ${workerCount} distinct, non-overlapping focus slices for parallel Swarm Workers.`,
    "Each slice should cover a clear aspect (e.g., subsystem, perspective, risk area, or verification angle).",
    `Output ONLY a numbered list of ${workerCount} concise one-line slice descriptions.`,
    "",
    `<objective>\n${task}\n</objective>`,
  ].join("\n");
}

export function buildSwarmWorkerPrompt(
  task: string,
  workerId: string,
  slice: string,
  stageLabel: string,
  boardId?: string,
): string {
  const boardSection = boardId
    ? `\n\n## Shared Message Board\nYou have access to \`swarm_board_read\` and \`swarm_board_post\` for \`boardId="${boardId}"\`.\n- Call \`swarm_board_read\` at the start or mid-run to check peer updates.\n- Post important discoveries, blockers, or handoffs via \`swarm_board_post\` (with \`author="${workerId}"\`).`
    : "";

  return `You are **Swarm Worker (${workerId})** in stage **${stageLabel}**.
A Synthesizer agent will later review all workers' contributions and consolidate the best elements.

<objective>
${task}
</objective>

<assigned_slice>
${slice}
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
): string {
  return `You are the **Swarm Verification & Critique Worker** (Stage 2 of Pipeline Conductor).
Review the Stage 1 Swarm Blackboard and worker outputs below.

<objective>
${task}
</objective>

<swarm_blackboard>
${blackboard}
</swarm_blackboard>

<stage1_outputs>
${stage1Outputs}
</stage1_outputs>

## Rules
1. Cross-check claims across workers for contradictions, blind spots, or unverified assumptions.
2. Spot-check critical file paths, symbols, or behaviors directly in the workspace.
3. Report:
   - **Verified Agreements**
   - **Contradictions & Corrections**
   - **Missing Coverage / Risks**`;
}

export function buildSwarmSynthesizerPrompt(
  task: string,
  mode: ResolvedSwarmMode,
  blackboard: string,
  workerOutputs: string,
  critiqueReport?: string,
): string {
  const critiqueSection = critiqueReport
    ? `\n\n<stage2_critique>\n${critiqueReport}\n</stage2_critique>`
    : "";

  return `You are the **Swarm Synthesizer** (${mode === "pipeline" ? "Pipeline Conductor" : "Swarm Orchestrator"}).
Consolidate all parallel workers' contributions into a single authoritative final response.

<objective>
${task}
</objective>

<swarm_blackboard>
${blackboard}
</swarm_blackboard>

<worker_outputs>
${workerOutputs}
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
): Promise<ResolvedSwarmMode> {
  if (requestedMode === "fanout" || requestedMode === "pipeline") {
    return requestedMode;
  }

  try {
    const res = await sessionClient.generate({
      sessionID,
      prompt: buildSwarmClassifyPrompt(task),
    });
    return parseSwarmClassifierDecision(res.text, task);
  } catch {
    return heuristicClassifySwarm(task);
  }
}

async function planSwarmSlices(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  workerCount: number,
): Promise<string[]> {
  try {
    const res = await sessionClient.generate({
      sessionID,
      prompt: buildSwarmSlicePlannerPrompt(task, workerCount),
    });
    return parseSwarmSlices(res.text, workerCount, task);
  } catch {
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
    mode: requestedMode = "auto",
    workers = 3,
    useWorktree = false,
    projectID: explicitProjectID,
    storage,
    worktree,
    modelOverride,
    onProgress,
    signal,
  } = options;

  const workerCount = Math.max(2, Math.min(6, Math.floor(workers)));
  const childSessionIDs: string[] = [];
  const boardId = `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  throwIfAborted(signal, "Swarm pipeline");
  await onProgress?.("Swarm Phase 1: Selecting orchestration mode & partitioning slices...");
  const mode = await resolveSwarmMode(
    sessionClient,
    sessionID,
    task,
    requestedMode,
  );
  throwIfAborted(signal, "Swarm pipeline");

  const slices = await planSwarmSlices(sessionClient, sessionID, task, workerCount);
  throwIfAborted(signal, "Swarm pipeline");

  if (storage) {
    try {
      await postToBoard(storage, boardId, {
        author: "coordinator",
        to: "all",
        message: `Mission (${mode}): ${task}\nSlices:\n${slices.map((s, i) => `${i + 1}. worker-${i + 1}: ${s}`).join("\n")}`,
      });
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
    }

    await onProgress?.(
      `Swarm Stage 1: Running ${workerCount} parallel Swarm Workers...`,
    );

    const settled = await Promise.allSettled(
      slices.map((slice, idx) =>
        runIsolatedWorker(
          sessionClient,
          sessionID,
          `Swarm Worker #${idx + 1}`,
          buildSwarmWorkerPrompt(
            task,
            `worker-${idx + 1}`,
            slice,
            mode === "pipeline" ? "Stage 1 (Generate/Explore)" : "Parallel Fan-Out",
            storage ? boardId : undefined,
          ),
          modelOverride,
          signal,
          createdWorktrees[idx],
        ),
      ),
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

    if (succeeded.length === 0) {
      throw new Error(
        `All ${workerCount} Swarm Workers failed: ${failed.map((f) => `${f.id}: ${f.error}`).join("; ")}`,
      );
    }

    const workerOutputsText = succeeded
      .map(
        (r) =>
          `<worker id="${r.id}" slice="${r.slice}">\n${r.output}\n</worker>`,
      )
      .join("\n\n");

    let critiqueReport: string | undefined;
    let stage2Status: string | undefined;

    if (mode === "pipeline") {
      const stage1Blackboard = renderSwarmBlackboard(task, mode, records);
      await onProgress?.(
        "Swarm Stage 2 (Pipeline Conductor): Running Verification & Critique worker...",
      );
      try {
        const critiqueRes = await runIsolatedWorker(
          sessionClient,
          sessionID,
          "Swarm Pipeline Critique",
          buildSwarmCritiqueWorkerPrompt(task, stage1Blackboard, workerOutputsText),
          modelOverride,
          signal,
        );
        childSessionIDs.push(critiqueRes.sessionID);
        critiqueReport = critiqueRes.text;
        stage2Status = `Completed (session ${critiqueRes.sessionID})`;
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        stage2Status = `Failed (continuing to Synthesizer): ${msg}`;
      }
    }

    const finalBlackboard = renderSwarmBlackboard(
      task,
      mode,
      records,
      stage2Status,
    );

    let boardPostsCount = 0;
    let boardLogSection = "";
    if (storage) {
      try {
        const posts = await readBoard(storage, boardId, 0);
        boardPostsCount = posts.length;
        if (posts.length > 0) {
          boardLogSection =
            "\n\n<shared_board_log>\n" +
            posts
              .map(
                (p) =>
                  `#${p.seq} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`,
              )
              .join("\n") +
            "\n</shared_board_log>";
        }
      } catch {
        // Non-fatal board read error
      }
    }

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
      ),
      modelOverride,
      signal,
    );
    childSessionIDs.push(synthRes.sessionID);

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
      report: synthRes.text,
    };
  } finally {
    if (worktree && effectiveProjectID && worktreesUsed > 0) {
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
