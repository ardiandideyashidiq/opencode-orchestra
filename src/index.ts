import { Plugin } from "@opencode/plugin";
import { postToBoard, readBoard } from "./board.js";
import {
  parseBoostArgs,
  parseModelRef,
  parseSwarmArgs,
  parseTeamworkArgs,
  type BoostMode,
  type ModelRef,
  type SwarmMode,
  type TeamworkMode,
} from "./parser.js";
import { runBoostPipeline, type BoostPipelineResult } from "./pipeline.js";
import { runSwarmPipeline, type SwarmPipelineResult } from "./swarm.js";
import {
  runTeamworkPipeline,
  type TeamworkPipelineResult,
} from "./teamwork.js";

interface PluginConfig {
  defaultMode?: BoostMode;
  improvementRounds?: number;
  maxExtraVerificationRounds?: number;
  teamworkDefaultMode?: TeamworkMode;
  teamworkQaRounds?: number;
  teamworkWorkers?: number;
  swarmDefaultMode?: SwarmMode;
  swarmWorkers?: number;
  model?: string;
}

function clampInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(min, Math.min(max, Math.floor(value)));
  }
  return fallback;
}

function readPluginConfig(options: Record<string, unknown> | undefined): {
  defaultMode: BoostMode;
  improvementRounds: number;
  maxExtraVerificationRounds: number;
  teamworkDefaultMode: TeamworkMode;
  teamworkQaRounds: number;
  teamworkWorkers: number;
  swarmDefaultMode: SwarmMode;
  swarmWorkers: number;
  modelOverride?: ModelRef;
} {
  const cfg = (options ?? {}) as PluginConfig;
  const defaultMode: BoostMode =
    cfg.defaultMode === "coder" || cfg.defaultMode === "investigate"
      ? cfg.defaultMode
      : "auto";
  const teamworkDefaultMode: TeamworkMode =
    cfg.teamworkDefaultMode === "swe" ||
    cfg.teamworkDefaultMode === "review" ||
    cfg.teamworkDefaultMode === "colosseum"
      ? cfg.teamworkDefaultMode
      : "auto";
  const swarmDefaultMode: SwarmMode =
    cfg.swarmDefaultMode === "fanout" || cfg.swarmDefaultMode === "pipeline"
      ? cfg.swarmDefaultMode
      : "auto";

  return {
    defaultMode,
    improvementRounds: clampInt(cfg.improvementRounds, 0, 5, 1),
    maxExtraVerificationRounds: clampInt(cfg.maxExtraVerificationRounds, 0, 3, 1),
    teamworkDefaultMode,
    teamworkQaRounds: clampInt(cfg.teamworkQaRounds, 0, 3, 1),
    teamworkWorkers: clampInt(cfg.teamworkWorkers, 2, 5, 2),
    swarmDefaultMode,
    swarmWorkers: clampInt(cfg.swarmWorkers, 2, 6, 3),
    modelOverride: parseModelRef(cfg.model),
  };
}

function formatBoostOutput(result: BoostPipelineResult): string {
  const pipelineName =
    result.mode === "coder" ? "DeepCoder" : "DeepInvestigator";
  return [
    `# Boost (${pipelineName}) — ${result.verificationVerdict}`,
    "",
    `- **Pipeline**: \`${pipelineName}\` (${result.roundsExecuted} improvement round(s))`,
    `- **Isolated sub-sessions**: ${result.childSessionIDs.length}`,
    "",
    result.report,
    "",
    "---",
    "## Orchestrator Spot-Check",
    result.verificationNote,
  ].join("\n");
}

function formatTeamworkOutput(result: TeamworkPipelineResult): string {
  const trackLabel =
    result.mode === "swe"
      ? "SWE Light"
      : result.mode === "review"
        ? "Review Track"
        : "Colosseum";
  return [
    `# Teamwork (${trackLabel}) — ${result.gateVerdict}`,
    "",
    `- **Track**: \`${trackLabel}\`${result.mode === "swe" ? ` (${result.qaRoundsExecuted} QA round(s))` : ""}`,
    `- **Isolated sub-sessions**: ${result.childSessionIDs.length}`,
    "",
    result.report,
    "",
    "---",
    "## Gate & Review Summary",
    result.gateSummary,
  ].join("\n");
}

function formatSwarmOutput(result: SwarmPipelineResult): string {
  const modeLabel =
    result.mode === "pipeline" ? "Pipeline Conductor" : "Swarm Orchestrator";
  return [
    `# Swarm (${modeLabel})`,
    "",
    `- **Workers**: ${result.succeededWorkers}/${result.workerCount} succeeded${result.failedWorkers > 0 ? ` (${result.failedWorkers} failed)` : ""}`,
    `- **Isolated sub-sessions**: ${result.childSessionIDs.length}`,
    "",
    result.report,
    "",
    "---",
    result.blackboard,
  ].join("\n");
}

export default Plugin.define({
  id: "opencode.orchestra",
  async setup(ctx) {
    const pluginCfg = readPluginConfig(
      ctx.options as unknown as Record<string, unknown>,
    );

    const formatModelSpec = (ref: ModelRef | undefined): string | undefined =>
      ref ? `${ref.providerID}/${ref.id}` : undefined;

    await ctx.command.transform((editor) => {
      editor.add({
        name: "boost",
        description:
          "Run multi-agent deep reasoning (Layer 0 + adversarial improvement + orchestrator verification) using the active model.",
        execute: async ({ sessionID, prompt, delivery }) => {
          const parsed = parseBoostArgs(prompt.text ?? "");
          if (!parsed.task) {
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              text: "The user ran `/boost` without a task. Briefly show them the usage: `/boost [--coder | --investigate] [--rounds=N] [--model=provider/model] <task>`.",
              delivery,
            });
            return;
          }

          const toolArgs = {
            task: parsed.task,
            mode: parsed.mode === "auto" ? pluginCfg.defaultMode : parsed.mode,
            rounds: parsed.rounds ?? pluginCfg.improvementRounds,
            ...(formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride)
              ? {
                  model: formatModelSpec(
                    parsed.modelOverride ?? pluginCfg.modelOverride,
                  ),
                }
              : {}),
          };

          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: [
              "You are the **Boost Orchestrator**.",
              "Immediately invoke the `boost` tool with the exact JSON arguments below (do not solve the task manually first), then present the verified result clearly to the user:",
              "```json",
              JSON.stringify(toolArgs, null, 2),
              "```",
            ].join("\n"),
            delivery,
          });
        },
      });

      editor.add({
        name: "teamwork",
        description:
          "Run role-based Teamwork multi-agent orchestration (SWE Light: Implementer + Reviewer/Critic + QA; Review Track; or Colosseum + Judge).",
        execute: async ({ sessionID, prompt, delivery }) => {
          const parsed = parseTeamworkArgs(prompt.text ?? "");
          if (!parsed.task) {
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              text: "The user ran `/teamwork` without a task. Briefly show them the usage: `/teamwork [--swe | --review | --colosseum] [--qa-rounds=N] [--workers=N] [--no-interview] [--model=provider/model] <task>`.",
              delivery,
            });
            return;
          }

          const toolArgs = {
            task: parsed.task,
            mode:
              parsed.mode === "auto"
                ? pluginCfg.teamworkDefaultMode
                : parsed.mode,
            qaRounds: parsed.qaRounds ?? pluginCfg.teamworkQaRounds,
            workers: parsed.workers ?? pluginCfg.teamworkWorkers,
            ...(formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride)
              ? {
                  model: formatModelSpec(
                    parsed.modelOverride ?? pluginCfg.modelOverride,
                  ),
                }
              : {}),
          };

          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: parsed.skipInterview
              ? [
                  "You are the **Teamwork Orchestrator**.",
                  "Immediately invoke the `teamwork` tool with the exact JSON arguments below (do not solve the task manually first), then present the verified result clearly to the user:",
                  "```json",
                  JSON.stringify(toolArgs, null, 2),
                  "```",
                ].join("\n")
              : [
                  "You are the **Teamwork Orchestrator**.",
                  "Before dispatching workers, conduct a brief upfront **scoping interview** (2–4 concise multiple-choice/clarifying questions about scope, constraints, and acceptance criteria) using the `question` tool (unless the task is already 100% unambiguous).",
                  "Once the user answers, immediately invoke the `teamwork` tool with the JSON arguments below plus `scopingContext` summarizing their answers, then present the verified result clearly:",
                  "```json",
                  JSON.stringify(toolArgs, null, 2),
                  "```",
                ].join("\n"),
            delivery,
          });
        },
      });

      editor.add({
        name: "swarm",
        description:
          "Run parallel Swarm multi-agent orchestration (Swarm Orchestrator fan-out or Pipeline Conductor multi-stage + Blackboard + Synthesizer).",
        execute: async ({ sessionID, prompt, delivery }) => {
          const parsed = parseSwarmArgs(prompt.text ?? "");
          if (!parsed.task) {
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              text: "The user ran `/swarm` without a task. Briefly show them the usage: `/swarm [--fanout | --pipeline] [--workers=N] [--worktree] [--model=provider/model] <task>`.",
              delivery,
            });
            return;
          }

          const toolArgs = {
            task: parsed.task,
            mode:
              parsed.mode === "auto"
                ? pluginCfg.swarmDefaultMode
                : parsed.mode,
            workers: parsed.workers ?? pluginCfg.swarmWorkers,
            ...(parsed.useWorktree ? { useWorktree: true } : {}),
            ...(formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride)
              ? {
                  model: formatModelSpec(
                    parsed.modelOverride ?? pluginCfg.modelOverride,
                  ),
                }
              : {}),
          };

          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: [
              "You are the **Swarm Orchestrator**.",
              "Immediately invoke the `swarm` tool with the exact JSON arguments below (do not solve the task manually first), then present the verified result clearly to the user:",
              "```json",
              JSON.stringify(toolArgs, null, 2),
              "```",
            ].join("\n"),
            delivery,
          });
        },
      });
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "boost",
        description:
          "Run the multi-agent Boost deep-reasoning pipeline (DeepCoder / DeepInvestigator + adversarial Improvement Worker + Orchestrator spot-check) on a complex task using the session's active model.",
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "The complex coding, debugging, refactoring, or investigation task.",
            },
            mode: {
              type: "string",
              enum: ["auto", "coder", "investigate"],
              description: "Pipeline mode: auto (default), coder, or investigate.",
            },
            rounds: {
              type: "integer",
              minimum: 0,
              maximum: 5,
              description: "Number of adversarial improvement rounds after Layer 0 (default 1).",
            },
            model: {
              type: "string",
              description: "Optional providerID/modelID override; omit to inherit the active session model.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            task: string;
            mode?: BoostMode;
            rounds?: number;
            model?: string;
          };

          const result = await runBoostPipeline(ctx.session, {
            sessionID: context.sessionID,
            task: input.task,
            mode: input.mode ?? pluginCfg.defaultMode,
            improvementRounds: input.rounds ?? pluginCfg.improvementRounds,
            maxExtraVerificationRounds: pluginCfg.maxExtraVerificationRounds,
            modelOverride:
              parseModelRef(input.model) ?? pluginCfg.modelOverride,
            signal: context.signal,
            onProgress: async (status) => {
              await context.progress({ status });
            },
          });

          return {
            content: formatBoostOutput(result),
          };
        },
      });

      editor.add({
        name: "teamwork",
        description:
          "Run role-based Teamwork orchestration: SWE Light (Implementer -> parallel Gate Reviewer & Critic -> QA fix loop), Review Track (parallel Reviewer & Critic -> Track Synthesizer), or Colosseum (competing contenders -> Judge).",
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "The engineering, review, or architecture comparison task.",
            },
            mode: {
              type: "string",
              enum: ["auto", "swe", "review", "colosseum"],
              description: "Teamwork track: auto (default), swe, review, or colosseum.",
            },
            qaRounds: {
              type: "integer",
              minimum: 0,
              maximum: 3,
              description: "Maximum QA fix rounds if SWE gate fails (default 1).",
            },
            workers: {
              type: "integer",
              minimum: 2,
              maximum: 5,
              description: "Number of competing contenders in colosseum mode (default 2).",
            },
            scopingContext: {
              type: "string",
              description: "Optional scoping interview answers, constraints, and acceptance criteria.",
            },
            model: {
              type: "string",
              description: "Optional providerID/modelID override; omit to inherit the active session model.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            task: string;
            mode?: TeamworkMode;
            qaRounds?: number;
            workers?: number;
            scopingContext?: string;
            model?: string;
          };

          const result = await runTeamworkPipeline(ctx.session, {
            sessionID: context.sessionID,
            task: input.task,
            mode: input.mode ?? pluginCfg.teamworkDefaultMode,
            maxQaRounds: input.qaRounds ?? pluginCfg.teamworkQaRounds,
            workers: input.workers ?? pluginCfg.teamworkWorkers,
            scopingContext: input.scopingContext,
            storage: ctx.storage,
            modelOverride:
              parseModelRef(input.model) ?? pluginCfg.modelOverride,
            signal: context.signal,
            onProgress: async (status) => {
              await context.progress({ status });
            },
          });

          return {
            content: formatTeamworkOutput(result),
          };
        },
      });

      editor.add({
        name: "swarm",
        description:
          "Run parallel Swarm orchestration: partitions a task into independent slices executed concurrently by isolated Swarm Workers, tracks status on a Swarm Blackboard, optionally runs a Pipeline Critique stage, and consolidates via a Synthesizer.",
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "The task to partition and execute across parallel Swarm Workers.",
            },
            mode: {
              type: "string",
              enum: ["auto", "fanout", "pipeline"],
              description: "Swarm mode: auto (default), fanout (single-stage), or pipeline (multi-stage with critique).",
            },
            workers: {
              type: "integer",
              minimum: 2,
              maximum: 6,
              description: "Number of parallel Swarm Workers (default 3).",
            },
            useWorktree: {
              type: "boolean",
              description: "Run each Swarm Worker in its own isolated git worktree (default false).",
            },
            model: {
              type: "string",
              description: "Optional providerID/modelID override; omit to inherit the active session model.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            task: string;
            mode?: SwarmMode;
            workers?: number;
            useWorktree?: boolean;
            model?: string;
          };

          const result = await runSwarmPipeline(ctx.session, {
            sessionID: context.sessionID,
            task: input.task,
            mode: input.mode ?? pluginCfg.swarmDefaultMode,
            workers: input.workers ?? pluginCfg.swarmWorkers,
            useWorktree: input.useWorktree ?? false,
            storage: ctx.storage,
            worktree: ctx.worktree,
            modelOverride:
              parseModelRef(input.model) ?? pluginCfg.modelOverride,
            signal: context.signal,
            onProgress: async (status) => {
              await context.progress({ status });
            },
          });

          return {
            content: formatSwarmOutput(result),
          };
        },
      });

      editor.add({
        name: "swarm_board_post",
        description:
          "Post a message or finding to the shared Swarm message board for peer workers and the Synthesizer.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier provided in your prompt.",
            },
            author: {
              type: "string",
              description: "Your worker ID (e.g. worker-1).",
            },
            to: {
              type: "string",
              description: "Optional recipient (e.g. all, worker-2, coordinator).",
            },
            message: {
              type: "string",
              description: "Concise status, finding, or blocker to share.",
            },
          },
          required: ["boardId", "author", "message"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = rawInput as {
            boardId: string;
            author: string;
            to?: string;
            message: string;
          };
          const post = await postToBoard(ctx.storage, input.boardId, {
            author: input.author,
            to: input.to,
            message: input.message,
          });
          return {
            content: `Posted #${post.seq} to board ${input.boardId}.`,
          };
        },
      });

      editor.add({
        name: "swarm_board_read",
        description:
          "Read messages from the shared Swarm message board.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier provided in your prompt.",
            },
            afterSeq: {
              type: "integer",
              minimum: 0,
              description: "Optional sequence cursor; only return posts with seq > afterSeq.",
            },
          },
          required: ["boardId"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = rawInput as {
            boardId: string;
            afterSeq?: number;
          };
          const posts = await readBoard(
            ctx.storage,
            input.boardId,
            input.afterSeq ?? 0,
          );
          if (posts.length === 0) {
            return { content: "(no new posts on board)" };
          }
          return {
            content: posts
              .map(
                (p) =>
                  `#${p.seq} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`,
              )
              .join("\n"),
          };
        },
      });
    });

    await ctx.command.reload();
    await ctx.tool.reload();
  },
});
