import { Plugin } from "@opencode/plugin";
import {
  createRunRegistry,
  dispatchBackground,
  MAX_RETAINED_RUNS,
  type VerificationOutcome,
} from "./dispatch.js";
import {
  archiveChannel,
  checkPeerWait,
  createChannel,
  detectBoardStalls,
  getBoardHead,
  listChannels,
  listSwarmTasks,
  postToBoard,
  readBoard,
  readBoardBySeqs,
  updateChannelSubscription,
  upsertSwarmTask,
  type SwarmTaskStatus,
} from "./board.js";
import {
  parseBoostArgs,
  parseModelRef,
  parseSwarmArgs,
  parseTeamworkArgs,
  type BoostMode,
  type BoostRouting,
  type ModelRef,
  type ResolvedTeamworkMode,
  type SwarmMode,
  type TeamworkMode,
} from "./parser.js";
import {
  DEFAULT_MAX_EXPLORATION_CALLS,
  DEFAULT_MAX_WORKER_TURNS,
  DEFAULT_WORKER_TIMEOUT_MS,
  runBoostPipeline,
  type BoostPipelineResult,
} from "./pipeline.js";
import { runSwarmPipeline, type SwarmPipelineResult } from "./swarm.js";
import { createSwarmControlPlane } from "./swarm-control.js";
import {
  runTeamworkPipeline,
  type TeamworkPipelineResult,
} from "./teamwork.js";
import { ORCHESTRA_SKILLS } from "./skills.js";
import { verifyReportAutomatically } from "./verify.js";
import {
  advanceSwarmWorkerOnOwnPost,
  applyContextHook,
  applyIdleParkGuardHook,
  clearCoordinatorOnIdle,
  boardHasOwner,
  getSwarmWorkerMeta,
  hasPendingRun,
  isBoardOwnerSession,
  isCoordinatorSession,
  isExplorationTool,
  isReadOnlyBlockedTool,
  isReadOnlySession,
  markSwarmWorkerRead,
  recordExplorationCall,
  recordWorkerTurn,
  registerCoordinatorSession,
  resetSessionRegistry,
  unregisterCoordinatorSession,
  WAIT_FOR_ORCHESTRA,
} from "./session-registry.js";

interface PluginConfig {
  defaultMode?: BoostMode;
  boostRouting?: BoostRouting;
  boostWorktree?: boolean;
  improvementRounds?: number;
  maxExtraVerificationRounds?: number;
  teamworkDefaultMode?: TeamworkMode;
  teamworkQaRounds?: number;
  teamworkWorkers?: number;
  swarmDefaultMode?: SwarmMode;
  swarmWorkers?: number;
  workerTimeoutMs?: number;
  maxWorkerTurns?: number;
  maxExplorationCalls?: number;
  model?: string;
}

type VerificationMode = "coder" | "investigate" | "review" | "generic";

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
  boostRouting: BoostRouting;
  boostWorktree: boolean;
  improvementRounds: number;
  maxExtraVerificationRounds: number;
  teamworkDefaultMode: TeamworkMode;
  teamworkQaRounds: number;
  teamworkWorkers: number;
  swarmDefaultMode: SwarmMode;
  swarmWorkers: number;
  workerTimeoutMs: number;
  maxWorkerTurns: number;
  maxExplorationCalls: number;
  modelOverride?: ModelRef;
} {
  const cfg = (options ?? {}) as PluginConfig;
  const defaultMode: BoostMode =
    cfg.defaultMode === "coder" || cfg.defaultMode === "investigate"
      ? cfg.defaultMode
      : "auto";
  const boostRouting: BoostRouting =
    cfg.boostRouting === "solo" || cfg.boostRouting === "delegate"
      ? cfg.boostRouting
      : "auto";
  const teamworkDefaultMode: TeamworkMode =
    cfg.teamworkDefaultMode === "swe" ||
    cfg.teamworkDefaultMode === "swe_light" ||
    cfg.teamworkDefaultMode === "review" ||
    cfg.teamworkDefaultMode === "document_review" ||
    cfg.teamworkDefaultMode === "colosseum" ||
    cfg.teamworkDefaultMode === "discover" ||
    cfg.teamworkDefaultMode === "audit"
      ? cfg.teamworkDefaultMode
      : "auto";
  const swarmDefaultMode: SwarmMode =
    cfg.swarmDefaultMode === "fanout" || cfg.swarmDefaultMode === "pipeline"
      ? cfg.swarmDefaultMode
      : "auto";

  return {
    defaultMode,
    boostRouting,
    boostWorktree: cfg.boostWorktree === true,
    improvementRounds: clampInt(cfg.improvementRounds, 0, 5, 1),
    maxExtraVerificationRounds: clampInt(cfg.maxExtraVerificationRounds, 0, 3, 1),
    teamworkDefaultMode,
    teamworkQaRounds: clampInt(cfg.teamworkQaRounds, 0, 3, 1),
    teamworkWorkers: clampInt(cfg.teamworkWorkers, 2, 5, 2),
    swarmDefaultMode,
    swarmWorkers: clampInt(cfg.swarmWorkers, 2, 6, 3),
    workerTimeoutMs: clampInt(cfg.workerTimeoutMs, 1000, 60 * 60 * 1000, DEFAULT_WORKER_TIMEOUT_MS),
    maxWorkerTurns: clampInt(cfg.maxWorkerTurns, 5, 200, DEFAULT_MAX_WORKER_TURNS),
    maxExplorationCalls: clampInt(cfg.maxExplorationCalls, 5, 200, DEFAULT_MAX_EXPLORATION_CALLS),
    modelOverride: parseModelRef(cfg.model),
  };
}

function verificationMode(requested: string): VerificationMode {
  if (requested === "swe" || requested === "swe_light") return "coder";
  if (requested === "document_review" || requested === "audit") return "review";
  if (requested === "discover") return "investigate";
  return requested === "investigate" || requested === "review" || requested === "coder"
    ? requested
    : "generic";
}

function formatBoostOutput(result: BoostPipelineResult): string {
  const pipelineName =
    result.mode === "coder" ? "DeepCoder" : "DeepInvestigator";
  const lines = [
    `# Boost (${pipelineName}) — ${result.verificationVerdict}`,
    "",
    `- **Pipeline**: \`${pipelineName}\` (routing=\`${result.routing}\`, ${result.roundsExecuted} improvement round(s))`,
    `- **Isolated sub-sessions**: ${result.childSessionIDs.length}`,
  ];
  if (result.worktreeDirectory) {
    lines.push(
      `- **Preserved Worktree**: \`${result.worktreeDirectory}\` (review & merge before cleanup)`,
    );
  } else if (result.worktreeFallback) {
    lines.push(
      "- **Worktree**: fell back to shared workspace (worktree creation unavailable)",
    );
  }
  lines.push("", result.report);
  return lines.join("\n");
}

function formatTeamworkOutput(result: TeamworkPipelineResult): string {
  const trackLabel =
    result.mode === "swe"
      ? "SWE Team"
      : result.mode === "swe_light"
        ? "SWE Light"
        : result.mode === "review"
          ? "Review Track"
          : result.mode === "document_review"
            ? "Document Review"
            : result.mode === "discover"
              ? "Duo Discovery"
              : result.mode === "audit"
                ? "Forensic & Victory Audit"
                : "Colosseum";
  return [
    `# Teamwork (${trackLabel}) — ${result.gateVerdict}`,
    "",
    `- **Track**: \`${trackLabel}\`${result.mode === "swe" ? ` (${result.qaRoundsExecuted} QA round(s))` : ""}`,
    `- **Isolated sub-sessions**: ${result.childSessionIDs.length}`,
    "",
    result.report,
    "",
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
    result.blackboard,
  ].join("\n");
}

function dispatchDirective(
  role: "boost" | "teamwork" | "swarm",
  args: object,
  mode: VerificationMode,
  askFirst = false,
): string {
  return [
    `[Orchestra ${role} command] The latest user message is the original request. Do not solve it inline and do not delegate it to a generic subagent.`,
    askFirst
      ? `Use the \`question\` (or \`ask_question\`) tool immediately with no preamble text to ask concise scoping questions first (do not ask in plain text when a question tool is available), then call the \`${role}\` tool with the user's answers in \`scopingContext\`.`
      : `Call the \`${role}\` tool immediately with these arguments and zero preamble text to the user, keeping the task verbatim. Resolve ambiguity internally; do not ask routine questions.`,
    JSON.stringify(args),
    `The ${role} pipeline controls every worker and verifier. ${WAIT_FOR_ORCHESTRA}`,
    `Verification mode: ${mode}.`,
  ].join("\n");
}

const EMPTY_TASK_DIRECTIVE: Record<"boost" | "teamwork" | "swarm", string> = {
  boost:
    "The user invoked /boost without an inline task. If the conversation has a clear pending task, call boost immediately with no preamble text. Otherwise show /boost [--coder | --investigate] [--rounds=N] <task>. Do not invent a task.",
  teamwork:
    "The user invoked /teamwork without an inline task. If a clear pending task exists, call teamwork immediately with no preamble text. Otherwise show /teamwork [--swe | --swe-light | --review | --doc-review | --audit | --discover | --colosseum] [--no-interview] <task>. Do not invent a task.",
  swarm:
    "The user invoked /swarm without an inline task. If a clear pending task exists, call swarm immediately with no preamble text. Otherwise show /swarm [--fanout | --pipeline] <task>. Do not invent a task.",
};

export default Plugin.define({
  id: "opencode.orchestra",
  async setup(ctx) {
    const pluginCfg = readPluginConfig(
      ctx.options as unknown as Record<string, unknown>,
    );
    const registrations: Array<{ readonly dispose: () => Promise<void> }> = [];
    const runRegistry = createRunRegistry(MAX_RETAINED_RUNS, {
      storage: ctx.storage,
    });
    await runRegistry.hydrate();
    const swarmControl = createSwarmControlPlane(
      ctx.session as any,
      ctx.storage,
      ctx.worktree as any,
    );

    const formatModelSpec = (ref: ModelRef | undefined): string | undefined =>
      ref ? `${ref.providerID}/${ref.id}` : undefined;

    // --- Board/control caller authorization (C3) ---
    // Identity is derived from the host-provided caller session, never from
    // LLM-supplied `author`/`workerId` arguments. Hosts that provide no
    // sessionID in tool context fall back to legacy behavior (documented
    // compatibility path); with a sessionID, unknown callers on known
    // boards are rejected.
    type BoardCaller =
      | { kind: "coordinator" }
      | { kind: "worker"; name: string }
      | { kind: "legacy" };

    const normalizeCallerName = (value: string): string =>
      value.trim().replace(/^@+/, "").toLowerCase();

    const resolveBoardCaller = (
      boardId: string,
      sessionID: string | undefined,
    ): BoardCaller | undefined => {
      if (!sessionID) return { kind: "legacy" };
      const meta = getSwarmWorkerMeta(sessionID);
      if (meta) {
        return meta.boardId === boardId
          ? { kind: "worker", name: meta.workerId }
          : undefined;
      }
      const member = swarmControl.findMemberBySession(boardId, sessionID);
      if (member) return { kind: "worker", name: member.name };
      if (isBoardOwnerSession(boardId, sessionID) || isCoordinatorSession(sessionID)) {
        return { kind: "coordinator" };
      }
      if (boardHasOwner(boardId)) return undefined;
      return { kind: "legacy" };
    };

    const authorizeBoardPost = (
      boardId: string,
      sessionID: string | undefined,
      claimedAuthor: string,
    ): { author: string } | { error: string } => {
      const caller = resolveBoardCaller(boardId, sessionID);
      if (!caller) {
        return {
          error: `Blocked: session "${sessionID}" is not a member of board "${boardId}" and cannot post as "${claimedAuthor}".`,
        };
      }
      if (caller.kind === "worker") {
        if (normalizeCallerName(claimedAuthor) !== normalizeCallerName(caller.name)) {
          return {
            error: `Blocked: caller session is worker "${caller.name}"; author "${claimedAuthor}" does not match (impersonation rejected).`,
          };
        }
        return { author: caller.name };
      }
      if (caller.kind === "coordinator") {
        if (normalizeCallerName(claimedAuthor) !== "coordinator") {
          return {
            error: `Blocked: coordinator caller may only post as "coordinator", not "${claimedAuthor}".`,
          };
        }
        return { author: "coordinator" };
      }
      return { author: claimedAuthor };
    };

    const authorizeControl = (
      boardId: string,
      sessionID: string | undefined,
    ): { error: string } | undefined => {
      if (!sessionID) return undefined;
      const caller = resolveBoardCaller(boardId, sessionID);
      if (caller?.kind === "worker") {
        return {
          error: `Blocked: worker "${caller.name}" cannot perform coordinator control operations on board "${boardId}".`,
        };
      }
      if (!caller) {
        return {
          error: `Blocked: session "${sessionID}" is not the coordinator/owner of board "${boardId}".`,
        };
      }
      return undefined;
    };

    const runVerifier = async (
      sessionID: string,
      task: string,
      report: string,
      mode: VerificationMode,
      modelOverride?: ModelRef,
      verifierTitle?: string,
      signal?: AbortSignal,
    ): Promise<VerificationOutcome> => {
      let vcsDiff: string | undefined;
      if (typeof (ctx as any).vcs?.diff === "function") {
        try {
          const raw = await (ctx as any).vcs.diff({});
          const text =
            typeof raw === "string"
              ? raw.slice(0, 12000)
              : (JSON.stringify(raw) ?? "").slice(0, 12000);
          if (text && text.trim()) {
            vcsDiff = text.length > 6000 ? `${text.slice(0, 6000)}\n...(diff truncated)` : text;
          }
        } catch {
          // Non-fatal VCS diff fetch
        }
      }
      const result = await verifyReportAutomatically(ctx.session, {
        sessionID,
        task,
        report,
        mode,
        verifierTitle,
        maxVerificationRounds: pluginCfg.maxExtraVerificationRounds + 1,
        timeoutMs: pluginCfg.workerTimeoutMs,
        signal,
        ...(vcsDiff ? { vcsDiff } : {}),
        ...(modelOverride ? { modelOverride } : {}),
      });
      if (!result.blocked) return { status: "verified", answer: result.answer };
      return {
        status: "blocked",
        detail: result.blockers.join("; "),
      };
    };

    const launchBoost = (params: {
      sessionID: string;
      task: string;
      mode: BoostMode;
      routing?: BoostRouting;
      rounds?: number;
      useWorktree?: boolean;
      skipVerification?: boolean;
      modelOverride?: ModelRef;
      additionalContext?: string;
      continueSessionID?: string;
    }): string => {
      let report = "";
      let verificationVerdict: "PASS" | "FAIL" | "SKIPPED" = "SKIPPED";
      let verificationNote = "";
      return dispatchBackground({
        session: ctx.session,
        sessionID: params.sessionID,
        role: "boost",
        task: params.task,
        registry: runRegistry,
        run: async ({ signal, onProgress }) => {
          const result = await runBoostPipeline(ctx.session, {
            sessionID: params.sessionID,
            task: params.task,
            additionalContext: params.additionalContext,
            continueSessionID: params.continueSessionID,
            mode: params.mode,
            routing: params.routing ?? pluginCfg.boostRouting,
            improvementRounds: params.rounds,
            defaultImprovementRounds: pluginCfg.improvementRounds,
            maxExtraVerificationRounds: pluginCfg.maxExtraVerificationRounds,
            skipVerification: params.skipVerification,
            useWorktree: params.useWorktree ?? pluginCfg.boostWorktree,
            worktree: ctx.worktree,
            storage: ctx.storage,
            maxWorkerTurns: pluginCfg.maxWorkerTurns,
            maxExplorationCalls: pluginCfg.maxExplorationCalls,
            modelOverride: params.modelOverride,
            timeoutMs: pluginCfg.workerTimeoutMs,
            onProgress,
            signal,
          });
          verificationVerdict = result.verificationVerdict;
          verificationNote = result.verificationNote;
          report = formatBoostOutput(result);
          return report;
        },
        verify: async () =>
          verificationVerdict === "FAIL"
            ? {
                status: "blocked",
                detail: verificationNote || "Boost verification failed.",
              }
            : { status: "verified", answer: report },
      });
    };

    const launchTeamwork = (params: {
      sessionID: string;
      task: string;
      mode: TeamworkMode;
      qaRounds?: number;
      workers?: number;
      scopingContext?: string;
      modelOverride?: ModelRef;
      additionalContext?: string;
    }): string => {
      let report = "";
      let resolvedMode: ResolvedTeamworkMode = "swe";
      let gateVerdict: "PASS" | "FAIL" | "N/A" = "N/A";
      let gateSummary = "";
      return dispatchBackground({
        session: ctx.session,
        sessionID: params.sessionID,
        role: "teamwork",
        task: params.task,
        registry: runRegistry,
        run: async ({ signal, onProgress }) => {
          const result = await runTeamworkPipeline(ctx.session, {
            sessionID: params.sessionID,
            task: params.task,
            additionalContext: params.additionalContext,
            mode: params.mode,
            maxQaRounds: params.qaRounds ?? pluginCfg.teamworkQaRounds,
            workers: params.workers ?? pluginCfg.teamworkWorkers,
            scopingContext: params.scopingContext,
            storage: ctx.storage,
            maxWorkerTurns: pluginCfg.maxWorkerTurns,
            maxExplorationCalls: pluginCfg.maxExplorationCalls,
            modelOverride: params.modelOverride,
            timeoutMs: pluginCfg.workerTimeoutMs,
            onProgress,
            signal,
          });
          resolvedMode = result.mode;
          gateVerdict = result.gateVerdict;
          gateSummary = result.gateSummary;
          report = formatTeamworkOutput(result);
          return report;
        },
        verify: async (_report, signal) => {
          if (gateVerdict === "FAIL") {
            return {
              status: "blocked",
              detail:
                gateSummary ||
                "Teamwork gate failed (FAIL); no verified answer. See the gate summary in the run report.",
            };
          }
          const outcome = await runVerifier(
            params.sessionID,
            params.task,
            report,
            verificationMode(resolvedMode),
            params.modelOverride,
            "Teamwork Victory Audit",
            signal,
          );
          if (outcome.status !== "verified") return outcome;
          return {
            status: "verified",
            answer: `${outcome.answer}\n\n---\n## Original Teamwork Report\n${report}`,
          };
        },
      });
    };

    const launchSwarm = (params: {
      sessionID: string;
      task: string;
      mode: SwarmMode;
      workers?: number;
      useWorktree?: boolean;
      modelOverride?: ModelRef;
      additionalContext?: string;
    }): string => {
      let report = "";
      return dispatchBackground({
        session: ctx.session,
        sessionID: params.sessionID,
        role: "swarm",
        task: params.task,
        registry: runRegistry,
        run: async ({ signal, onProgress }) => {
          const result = await runSwarmPipeline(ctx.session, {
            sessionID: params.sessionID,
            task: params.task,
            additionalContext: params.additionalContext,
            mode: params.mode,
            workers: params.workers ?? pluginCfg.swarmWorkers,
            useWorktree: params.useWorktree ?? false,
            storage: ctx.storage,
            worktree: ctx.worktree,
            modelOverride: params.modelOverride,
            timeoutMs: pluginCfg.workerTimeoutMs,
            onProgress,
            signal,
          });
          report = formatSwarmOutput(result);
          return report;
        },
        verify: async (_report, signal) => {
          const outcome = await runVerifier(
            params.sessionID,
            params.task,
            report,
            "generic",
            params.modelOverride,
            undefined,
            signal,
          );
          if (outcome.status !== "verified") return outcome;
          // Preserve the original Swarm report (blackboard + preserved
          // worktree merge notes) alongside the verifier's plain answer.
          return {
            status: "verified",
            answer: `${outcome.answer}\n\n---\n## Original Swarm Report (with blackboard & preserved worktrees)\n${report}`,
          };
        },
      });
    };

    const dispatched = (runID: string) => ({
      content: `${runID} is pending. ${WAIT_FOR_ORCHESTRA}`,
    });

    const cmdReg = await ctx.command.transform((editor) => {
      editor.add({
        name: "boost",
        description:
          "Run multi-agent deep reasoning (Layer 0 + adversarial improvement + orchestrator verification) using the active model.",
        execute: async ({ sessionID, prompt, delivery }) => {
          if (hasPendingRun(sessionID)) {
            await ctx.session.synthetic({ sessionID, resume: false, text: WAIT_FOR_ORCHESTRA });
            return;
          }
          const parsed = parseBoostArgs(prompt.text ?? "");
          const effectiveMode =
            parsed.mode === "auto" ? pluginCfg.defaultMode : parsed.mode;
          const effectiveRouting =
            parsed.routing === "auto" ? pluginCfg.boostRouting : parsed.routing;
          const modelOverride = parsed.modelOverride ?? pluginCfg.modelOverride;
          if (parsed.task) {
            const runID = launchBoost({
              sessionID,
              task: parsed.task,
              mode: effectiveMode,
              routing: effectiveRouting,
              rounds: parsed.rounds,
              useWorktree: parsed.useWorktree || pluginCfg.boostWorktree,
              skipVerification: parsed.skipVerification,
              modelOverride,
            });
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: `[Orchestra] Dispatched ${runID} directly (mode=${effectiveMode}, routing=${effectiveRouting}). Results will arrive automatically when complete.`,
            });
            return;
          }
          registerCoordinatorSession(sessionID, "boost", {
            directive: EMPTY_TASK_DIRECTIVE.boost,
          });
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: prompt.text || "/boost",
            delivery,
          });
        },
      });

      editor.add({
        name: "teamwork",
        description:
          "Run role-based Teamwork multi-agent orchestration (SWE Light, Review Track, Audit Track, Duo Discovery, or Colosseum + Verifier + Judge).",
        execute: async ({ sessionID, prompt, delivery }) => {
          if (hasPendingRun(sessionID)) {
            await ctx.session.synthetic({ sessionID, resume: false, text: WAIT_FOR_ORCHESTRA });
            return;
          }
          const parsed = parseTeamworkArgs(prompt.text ?? "");
          const effectiveMode =
            parsed.mode === "auto"
              ? pluginCfg.teamworkDefaultMode
              : parsed.mode;
          const modelOverride = parsed.modelOverride ?? pluginCfg.modelOverride;
          if (parsed.task && parsed.skipInterview) {
            const runID = launchTeamwork({
              sessionID,
              task: parsed.task,
              mode: effectiveMode,
              qaRounds: parsed.qaRounds ?? pluginCfg.teamworkQaRounds,
              workers: parsed.workers ?? pluginCfg.teamworkWorkers,
              modelOverride,
            });
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: `[Orchestra] Dispatched ${runID} directly (mode=${effectiveMode}). Results will arrive automatically when complete.`,
            });
            return;
          }
          const baseArgs = {
            ...(parsed.task ? { task: parsed.task } : {}),
            mode: effectiveMode,
            qaRounds: parsed.qaRounds ?? pluginCfg.teamworkQaRounds,
            workers: parsed.workers ?? pluginCfg.teamworkWorkers,
            ...(formatModelSpec(modelOverride)
              ? { model: formatModelSpec(modelOverride) }
              : {}),
          };
          registerCoordinatorSession(sessionID, "teamwork", {
            directive: parsed.task
              ? dispatchDirective("teamwork", baseArgs, verificationMode(effectiveMode), true)
              : EMPTY_TASK_DIRECTIVE.teamwork,
            ...(parsed.task ? { allowedTools: ["question", "ask_question"] } : {}),
          });
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: prompt.text || "/teamwork",
            delivery,
          });
        },
      });

      editor.add({
        name: "swarm",
        description:
          "Run parallel Swarm multi-agent orchestration (Swarm Orchestrator fan-out or Pipeline Conductor multi-stage + Blackboard + Synthesizer).",
        execute: async ({ sessionID, prompt, delivery }) => {
          if (hasPendingRun(sessionID)) {
            await ctx.session.synthetic({ sessionID, resume: false, text: WAIT_FOR_ORCHESTRA });
            return;
          }
          const parsed = parseSwarmArgs(prompt.text ?? "");
          const effectiveMode =
            parsed.mode === "auto" ? pluginCfg.swarmDefaultMode : parsed.mode;
          const modelOverride = parsed.modelOverride ?? pluginCfg.modelOverride;
          if (parsed.task) {
            const runID = launchSwarm({
              sessionID,
              task: parsed.task,
              mode: effectiveMode,
              workers: parsed.workers ?? pluginCfg.swarmWorkers,
              useWorktree: parsed.useWorktree,
              modelOverride,
            });
            await ctx.session.synthetic({
              sessionID,
              resume: false,
              text: `[Orchestra] Dispatched ${runID} directly (mode=${effectiveMode}). Results will arrive automatically when complete.`,
            });
            return;
          }
          registerCoordinatorSession(sessionID, "swarm", {
            directive: EMPTY_TASK_DIRECTIVE.swarm,
          });
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: prompt.text || "/swarm",
            delivery,
          });
        },
      });
    });
    if (cmdReg) registrations.push(cmdReg);

    const toolReg = await ctx.tool.transform((editor) => {
      editor.add({
        name: "boost",
        description:
          "Run the multi-agent Boost deep-reasoning pipeline (DeepCoder / DeepInvestigator + adversarial Improvement Worker + Orchestrator spot-check) on a complex task using the session's active model.",
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "The complex coding, debugging, refactoring, or investigation task (verbatim).",
            },
            additionalContext: {
              type: "string",
              description:
                "Optional relevant context from earlier turns or prior progress (omit on first turn; do not inject your own solution).",
            },
            continueSessionID: {
              type: "string",
              description:
                "Optional existing worker session ID to continue instead of spawning a fresh Layer 0 session.",
            },
            mode: {
              type: "string",
              enum: ["auto", "coder", "investigate"],
              description: "Pipeline mode: auto (default), coder, or investigate.",
            },
            routing: {
              type: "string",
              enum: ["auto", "solo", "delegate"],
              description: "Routing strategy: auto (default; solo for simple tasks, delegate for complex tasks), solo, or delegate.",
            },
            rounds: {
              type: "integer",
              minimum: 0,
              maximum: 5,
              description: "Number of adversarial improvement rounds after Layer 0 (default 1 in delegate mode, 0 in solo mode).",
            },
            useWorktree: {
              type: "boolean",
              description: "Run coder workers in an isolated git worktree with automatic rollback on abort/failure (default false).",
            },
            skipVerification: {
              type: "boolean",
              description: "Skip Phase 3 independent orchestrator verification (default false).",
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
          if (hasPendingRun(context.sessionID)) return { content: WAIT_FOR_ORCHESTRA };
          const input = rawInput as {
            task: string;
            additionalContext?: string;
            continueSessionID?: string;
            mode?: BoostMode;
            routing?: BoostRouting;
            rounds?: number;
            useWorktree?: boolean;
            skipVerification?: boolean;
            model?: string;
          };

          const modelOverride =
            parseModelRef(input.model) ?? pluginCfg.modelOverride;
          const runID = launchBoost({
            sessionID: context.sessionID,
            task: input.task,
            mode: input.mode ?? pluginCfg.defaultMode,
            routing: input.routing ?? pluginCfg.boostRouting,
            rounds: typeof input.rounds === "number" ? clampInt(input.rounds, 0, 5, pluginCfg.improvementRounds) : undefined,
            useWorktree: input.useWorktree ?? pluginCfg.boostWorktree,
            skipVerification: input.skipVerification,
            modelOverride,
            additionalContext: input.additionalContext,
            continueSessionID: input.continueSessionID,
          });
          unregisterCoordinatorSession(context.sessionID);
          return dispatched(runID);
        },
      });

      editor.add({
        name: "teamwork",
        description:
          "Run role-based Teamwork orchestration: SWE Light (Implementer -> parallel Gate Reviewer & Critic -> QA fix loop), Review Track (parallel Reviewer & Critic -> Track Synthesizer), Audit Track (Forensic + Victory Auditors -> Synthesizer), Duo Discovery (Explorer + Empirical Challenger -> Knowledge Curator), or Colosseum (competing contenders -> independent Verifier -> Judge).",
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "The engineering, review, audit, discovery, or architecture comparison task (verbatim).",
            },
            additionalContext: {
              type: "string",
              description:
                "Optional relevant context from earlier conversation turns.",
            },
            mode: {
              type: "string",
              enum: ["auto", "swe", "swe_light", "review", "document_review", "audit", "discover", "colosseum"],
              description:
                "Teamwork track: auto (default), swe, swe_light, review, document_review, audit, discover, or colosseum.",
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
          if (hasPendingRun(context.sessionID)) return { content: WAIT_FOR_ORCHESTRA };
          const input = rawInput as {
            task: string;
            additionalContext?: string;
            mode?: TeamworkMode;
            qaRounds?: number;
            workers?: number;
            scopingContext?: string;
            model?: string;
          };
          if (!input.task || !input.task.trim()) {
            return { content: "Blocked: teamwork requires a non-empty task description." };
          }

          const modelOverride =
            parseModelRef(input.model) ?? pluginCfg.modelOverride;
          const runID = launchTeamwork({
            sessionID: context.sessionID,
            task: input.task,
            mode: input.mode ?? pluginCfg.teamworkDefaultMode,
            qaRounds: clampInt(input.qaRounds, 0, 3, pluginCfg.teamworkQaRounds),
            workers: clampInt(input.workers, 2, 5, pluginCfg.teamworkWorkers),
            scopingContext: input.scopingContext,
            modelOverride,
            additionalContext: input.additionalContext,
          });
          unregisterCoordinatorSession(context.sessionID);
          return dispatched(runID);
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
              description: "The task to partition and execute across parallel Swarm Workers (verbatim).",
            },
            additionalContext: {
              type: "string",
              description:
                "Optional relevant context from earlier conversation turns.",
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
          if (hasPendingRun(context.sessionID)) return { content: WAIT_FOR_ORCHESTRA };
          const input = rawInput as {
            task: string;
            additionalContext?: string;
            mode?: SwarmMode;
            workers?: number;
            useWorktree?: boolean;
            model?: string;
          };

          const modelOverride =
            parseModelRef(input.model) ?? pluginCfg.modelOverride;
          const runID = launchSwarm({
            sessionID: context.sessionID,
            task: input.task,
            mode: input.mode ?? pluginCfg.swarmDefaultMode,
            workers: clampInt(input.workers, 2, 6, pluginCfg.swarmWorkers),
            useWorktree: input.useWorktree ?? false,
            modelOverride,
            additionalContext: input.additionalContext,
          });
          unregisterCoordinatorSession(context.sessionID);
          return dispatched(runID);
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
            channel: {
              type: "string",
              description: "Optional topic channel name (default: main).",
            },
            replyTo: {
              type: "integer",
              minimum: 1,
              description: "Optional post sequence number (#seq) this message replies to.",
            },
            message: {
              type: "string",
              description: "Concise status, finding, or blocker to share.",
            },
          },
          required: ["boardId", "author", "message"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            author: string;
            to?: string;
            channel?: string;
            replyTo?: number;
            message: string;
          };
          const auth = authorizeBoardPost(input.boardId, context?.sessionID, input.author);
          if ("error" in auth) return { content: auth.error };
          const effectiveAuthor = auth.author;
          const post = await postToBoard(ctx.storage, input.boardId, {
            author: effectiveAuthor,
            to: input.to,
            channel: input.channel,
            replyTo: input.replyTo,
            message: input.message,
          });
          swarmControl.touchMember(input.boardId, effectiveAuthor);
          advanceSwarmWorkerOnOwnPost(input.boardId, effectiveAuthor, post.seq);
          const woken = await swarmControl.notifyMentions(input.boardId, post);
          return {
            content: `Posted #${post.seq} to board ${input.boardId}${post.channel ? ` (#${post.channel})` : ""}${woken.length > 0 ? ` (woke: ${woken.map((w) => `@${w}`).join(", ")})` : ""}.`,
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
            workerId: {
              type: "string",
              description: "Optional worker ID to advance your read cursor.",
            },
            channel: {
              type: "string",
              description: "Optional topic channel filter.",
            },
            afterSeq: {
              type: "integer",
              minimum: 0,
              description: "Optional sequence cursor; only return posts with seq > afterSeq.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              description: "Optional maximum number of posts to return.",
            },
            seqs: {
              type: "array",
              items: { type: "integer", minimum: 1 },
              description: "Optional specific post sequence numbers to fetch directly.",
            },
          },
          required: ["boardId"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            workerId?: string;
            channel?: string;
            afterSeq?: number;
            limit?: number;
            seqs?: number[];
          };
          const posts =
            Array.isArray(input.seqs) && input.seqs.length > 0
              ? await readBoardBySeqs(ctx.storage, input.boardId, input.seqs)
              : await readBoard(
                  ctx.storage,
                  input.boardId,
                  input.afterSeq ?? 0,
                  input.channel,
                  input.limit,
                );
          const caller = resolveBoardCaller(input.boardId, context?.sessionID);
          if (caller?.kind === "worker") {
            swarmControl.touchMember(input.boardId, caller.name);
          }
          if (input.workerId && posts.length > 0) {
            const mayAdvance =
              caller?.kind === "legacy" ||
              (caller?.kind === "worker" &&
                normalizeCallerName(input.workerId) === normalizeCallerName(caller.name));
            if (caller?.kind === "worker" && !mayAdvance) {
              return {
                content: `Blocked: worker "${caller.name}" cannot advance the read cursor of "${input.workerId}".`,
              };
            }
            if (mayAdvance) {
              const latestSeq = Math.max(...posts.map((p) => p.seq));
              markSwarmWorkerRead(input.boardId, input.workerId, latestSeq);
            }
          }
          if (posts.length === 0) {
            return { content: "(no new posts on board)" };
          }
          return {
            content: posts
              .map(
                (p) =>
                  `#${p.seq}${p.channel ? ` [#${p.channel}]` : ""}${p.replyTo ? ` (replyTo=#${p.replyTo})` : ""} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`,
              )
              .join("\n"),
          };
        },
      });

      editor.add({
        name: "swarm_board_head",
        description:
          "Lightweight check of the Swarm message board head (latest sequence number, post count, and active authors).",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier provided in your prompt.",
            },
          },
          required: ["boardId"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = rawInput as { boardId: string };
          const head = await getBoardHead(ctx.storage, input.boardId);
          return {
            content: `boardId="${input.boardId}" latestSeq=${head.latestSeq} totalPosts=${head.totalPosts} authors=${head.authors.join(", ") || "(none)"}`,
          };
        },
      });

      editor.add({
        name: "swarm_wait_check",
        description:
          "Check for unread peer messages addressed to your workerId or 'all' before finishing or parking.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier provided in your prompt.",
            },
            workerId: {
              type: "string",
              description: "Your worker ID (e.g. worker-1).",
            },
            afterSeq: {
              type: "integer",
              minimum: 0,
              description: "Last sequence number you have already read (default 0).",
            },
          },
          required: ["boardId", "workerId"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            workerId: string;
            afterSeq?: number;
          };
          const caller = resolveBoardCaller(input.boardId, context?.sessionID);
          if (!caller) {
            return {
              content: `Blocked: session "${context?.sessionID}" is not a member of board "${input.boardId}".`,
            };
          }
          if (
            caller.kind === "worker" &&
            normalizeCallerName(input.workerId) !== normalizeCallerName(caller.name)
          ) {
            return {
              content: `Blocked: caller is worker "${caller.name}"; cannot check wait state for "${input.workerId}".`,
            };
          }
          if (caller.kind === "worker") {
            swarmControl.touchMember(input.boardId, caller.name);
          }
          const defaultAfterSeq =
            context?.sessionID ? (getSwarmWorkerMeta(context.sessionID)?.lastSeenSeq ?? 0) : 0;
          const status = await checkPeerWait(
            ctx.storage,
            input.boardId,
            input.workerId,
            input.afterSeq ?? defaultAfterSeq,
          );
          if (
            status.latestSeq > 0 &&
            (caller.kind === "legacy" || caller.kind === "worker")
          ) {
            markSwarmWorkerRead(input.boardId, input.workerId, status.latestSeq);
          }
          if (!status.hasUnreadPeerActivity) {
            return { content: "(no unread peer activity)" };
          }
          return {
            content: status.unreadForWorker
              .map(
                (p) =>
                  `#${p.seq}${p.channel ? ` [#${p.channel}]` : ""}${p.replyTo ? ` (replyTo=#${p.replyTo})` : ""} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`,
              )
              .join("\n"),
          };
        },
      });
      editor.add({
        name: "swarm_spawn",
        description:
          "Spawn one or more persistent Swarm workers onto a shared board (supports sharding via tasks[] or n, optional worktree isolation, and board title). Workers park in waiting state and wake automatically when @mentioned.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "Shared Swarm board ID (reuse an existing boardId or create a new one).",
            },
            name: {
              type: "string",
              description: "Unique worker roster name (or base name when n > 1 or tasks is set).",
            },
            brief: {
              type: "string",
              description: "Clear assignment and definition of done for this worker.",
            },
            tasks: {
              type: "array",
              maxItems: 6,
              items: { type: "string" },
              description: "Optional per-worker slice targets; spawns <name>-1..<name>-k.",
            },
            n: {
              type: "integer",
              minimum: 1,
              maximum: 6,
              description: "Optional number of homogeneous copies to spawn (<name>-1..<name>-n).",
            },
            useWorktree: {
              type: "boolean",
              description: "If true, give each spawned worker its own isolated git worktree.",
            },
            title: {
              type: "string",
              description: "Optional short title/goal for the Swarm board.",
            },
            channels: {
              type: "array",
              items: { type: "string" },
              description: "Optional board channels to subscribe this worker to (default: ['main']).",
            },
            forkFrom: {
              type: "string",
              description: "Optional member name (or 'coordinator') whose conversation context to fork.",
            },
            model: {
              type: "string",
              description: "Optional provider/model override.",
            },
          },
          required: ["boardId", "name", "brief"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            name: string;
            brief: string;
            tasks?: string[];
            n?: number;
            useWorktree?: boolean;
            title?: string;
            channels?: string[];
            forkFrom?: string;
            model?: string;
          };
          {
            const ctl = authorizeControl(input.boardId, context.sessionID);
            // Spawning a brand-new board has no owner yet; authorizeControl
            // only rejects known workers / non-owners of known boards.
            if (ctl) return { content: ctl.error };
          }
          if (input.title) {
            swarmControl.setTitle(input.boardId, input.title);
          }
          const modelOverride = parseModelRef(input.model) ?? pluginCfg.modelOverride;
          const slices: Array<{ name: string; brief: string }> =
            Array.isArray(input.tasks) && input.tasks.length > 0
              ? input.tasks.slice(0, 6).map((t, idx) => ({
                  name: `${input.name}-${idx + 1}`,
                  brief: `${input.brief}\n\nAssigned slice: ${t}`,
                }))
              : input.n && input.n > 1
                ? Array.from({ length: Math.min(6, input.n) }, (_, idx) => ({
                    name: `${input.name}-${idx + 1}`,
                    brief: input.brief,
                  }))
                : [{ name: input.name, brief: input.brief }];

          const settled = await Promise.allSettled(
            slices.map((s) =>
              swarmControl.spawn({
                parentSessionID: context.sessionID,
                boardId: input.boardId,
                name: s.name,
                brief: s.brief,
                useWorktree: input.useWorktree,
                channels: input.channels,
                forkFrom: input.forkFrom,
                modelOverride,
              }),
            ),
          );
          const spawned: Array<Awaited<ReturnType<typeof swarmControl.spawn>>> = [];
          const failures: string[] = [];
          settled.forEach((r, idx) => {
            if (r.status === "fulfilled") spawned.push(r.value);
            else
              failures.push(
                `${slices[idx].name}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
              );
          });
          if (failures.length > 0) {
            // Roll back any workers spawned by this call so a partial
            // failure does not leave a half-created shard set behind.
            for (const m of spawned) {
              await swarmControl.kill(input.boardId, m.name).catch(() => {});
            }
            return {
              content: `Spawn failed (${failures.length}/${slices.length}): ${failures.join("; ")}`,
            };
          }
          return {
            content: spawned
              .map(
                (m) =>
                  `Spawned @${m.name} (session=${m.sessionID}${m.worktreeDirectory ? `, worktree=${m.worktreeDirectory}` : m.worktreeFallback ? ", worktree=fallback(read-only)" : ""}) on board ${m.boardId}.`,
              )
              .join("\n"),
          };
        },
      });

      editor.add({
        name: "swarm_status",
        description:
          "Inspect the dynamic Swarm roster and board head for a given boardId.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier.",
            },
          },
          required: ["boardId"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = rawInput as { boardId: string };
          const st = await swarmControl.status(input.boardId);
          const rosterLines =
            st.members.length === 0
              ? "(no active roster members)"
              : st.members
                  .map(
                    (m) =>
                      `- @${m.name} [${m.status}] session=${m.sessionID}${m.worktreeDirectory ? ` worktree=${m.worktreeDirectory}` : m.worktreeFallback ? " worktree=fallback(read-only)" : ""}`,
                  )
                  .join("\n");
          return {
            content: `boardId="${st.boardId}"${st.title ? ` title="${st.title}"` : ""} latestSeq=${st.latestSeq} totalPosts=${st.totalPosts}\n${rosterLines}`,
          };
        },
      });

      editor.add({
        name: "swarm_kill",
        description:
          "Stop and remove a worker from a dynamic Swarm board.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier.",
            },
            name: {
              type: "string",
              description: "Roster name of the worker to stop.",
            },
          },
          required: ["boardId", "name"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as { boardId: string; name: string };
          const ctl = authorizeControl(input.boardId, context?.sessionID);
          if (ctl) return { content: ctl.error };
          const killed = await swarmControl.kill(input.boardId, input.name);
          return {
            content: killed
              ? `Stopped @${input.name} on board ${input.boardId}.`
              : `Worker @${input.name} not active on board ${input.boardId}.`,
          };
        },
      });

      editor.add({
        name: "swarm_board_status",
        description:
          "Return a live status table for a Swarm board (member states, read cursors, latest post seq, channels).",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier.",
            },
          },
          required: ["boardId"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = rawInput as { boardId: string };
          const [st, head, tasks] = await Promise.all([
            swarmControl.status(input.boardId),
            getBoardHead(ctx.storage, input.boardId),
            listSwarmTasks(ctx.storage, input.boardId).catch(() => []),
          ]);
          const stalls = await detectBoardStalls(ctx.storage, input.boardId, st.members);
          const rows =
            st.members.length === 0
              ? "(no dynamic roster members)"
              : st.members
                  .map((m) => {
                    const meta = getSwarmWorkerMeta(m.sessionID);
                    const modelStr = m.model ? `${m.model.providerID}/${m.model.id}` : "inherited";
                    return `| @${m.name} | ${m.status} | ${modelStr} | #${meta?.lastSeenSeq ?? 0} | ${m.lastError ?? "-"} |`;
                  })
                  .join("\n");
          const taskLines =
            tasks.length > 0
              ? [
                  "",
                  "### Tasks",
                  ...tasks.map(
                    (t) =>
                      `- **${t.id}** [${t.status}]${t.assignee ? ` (@${t.assignee})` : ""}: ${t.title}${t.summary ? ` — ${t.summary}` : ""}`,
                  ),
                ]
              : [];
          const stallLines =
            stalls.length > 0
              ? [
                  "",
                  "### Stall Warnings",
                  ...stalls.map((w) => `- [${w.kind}] ${w.detail}`),
                ]
              : [];
          return {
            content: [
              `boardId="${input.boardId}"${st.title ? ` title="${st.title}"` : ""} latestSeq=${head.latestSeq} totalPosts=${head.totalPosts} channels=${head.channels.join(", ") || "main"}`,
              "",
              "| Member | State | Model | Read | Error |",
              "| :--- | :--- | :--- | :--- | :--- |",
              rows,
              ...taskLines,
              ...stallLines,
            ].join("\n"),
          };
        },
      });

      editor.add({
        name: "swarm_model",
        description:
          "Switch a waiting or failed Swarm worker to another provider/model without killing its conversation history.",
        input: {
          type: "object",
          properties: {
            boardId: {
              type: "string",
              description: "The Swarm board identifier.",
            },
            name: {
              type: "string",
              description: "Roster name of the worker to switch.",
            },
            model: {
              type: "string",
              description: "Target model in provider/model format.",
            },
            reason: {
              type: "string",
              description: "Optional reason for the model switch (e.g. quota exhaustion).",
            },
          },
          required: ["boardId", "name", "model"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            name: string;
            model: string;
            reason?: string;
          };
          const ctl = authorizeControl(input.boardId, context?.sessionID);
          if (ctl) return { content: ctl.error };
          const parsedModel = parseModelRef(input.model);
          if (!parsedModel) {
            return { content: `Invalid model spec "${input.model}". Expected "provider/model".` };
          }
          let ok: boolean;
          try {
            ok = await swarmControl.switchModel(
              input.boardId,
              input.name,
              parsedModel,
              input.reason,
            );
          } catch (err) {
            return {
              content: err instanceof Error ? err.message : String(err),
            };
          }
          return {
            content: ok
              ? `Switched @${input.name} to ${parsedModel.providerID}/${parsedModel.id}.`
              : `Worker @${input.name} not found on board ${input.boardId}.`,
          };
        },
      });

      editor.add({
        name: "swarm_channel",
        description:
          "Manage topic channels on a Swarm board (create, list, subscribe, unsubscribe, archive).",
        input: {
          type: "object",
          properties: {
            boardId: { type: "string", description: "The Swarm board identifier." },
            op: {
              type: "string",
              enum: ["create", "list", "subscribe", "unsubscribe", "archive"],
              description: "Channel operation to perform.",
            },
            name: { type: "string", description: "Channel name (required for create/subscribe/unsubscribe/archive)." },
            member: { type: "string", description: "Member name (for create creator or subscribe/unsubscribe)." },
            topic: { type: "string", description: "Optional channel topic description (for create)." },
          },
          required: ["boardId", "op"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            op: "create" | "list" | "subscribe" | "unsubscribe" | "archive";
            name?: string;
            member?: string;
            topic?: string;
          };
          if (input.op !== "list") {
            const ctl = authorizeControl(input.boardId, context?.sessionID);
            if (ctl) return { content: ctl.error };
          }
          if (input.op === "list") {
            const channels = await listChannels(ctx.storage, input.boardId);
            if (channels.length === 0) return { content: "(no topic channels; only #main exists)" };
            return {
              content: channels
                .map(
                  (c) =>
                    `- #${c.name}${c.archived ? " [archived]" : ""} subscribers=[${c.subscribers.join(", ")}]${c.topic ? ` — ${c.topic}` : ""}`,
                )
                .join("\n"),
            };
          }
          if (!input.name) return { content: `Channel name is required for op="${input.op}".` };
          if (input.op === "create") {
            const ch = await createChannel(
              ctx.storage,
              input.boardId,
              input.name,
              input.member ?? "coordinator",
              input.topic,
            );
            return { content: `Created channel #${ch.name} on board ${input.boardId}.` };
          }
          if (input.op === "archive") {
            const ok = await archiveChannel(ctx.storage, input.boardId, input.name);
            return { content: ok ? `Archived channel #${input.name}.` : `Channel #${input.name} not found.` };
          }
          const updated = await updateChannelSubscription(
            ctx.storage,
            input.boardId,
            input.name,
            input.member ?? "coordinator",
            input.op === "subscribe",
          );
          return {
            content: updated
              ? `Updated #${updated.name} subscribers: [${updated.subscribers.join(", ")}].`
              : `Channel #${input.name} not found.`,
          };
        },
      });

      editor.add({
        name: "swarm_title",
        description: "Set or update the title/goal of an active Swarm board.",
        input: {
          type: "object",
          properties: {
            boardId: { type: "string", description: "The Swarm board identifier." },
            title: { type: "string", description: "Short title/goal for the Swarm." },
          },
          required: ["boardId", "title"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as { boardId: string; title: string };
          const ctl = authorizeControl(input.boardId, context?.sessionID);
          if (ctl) return { content: ctl.error };
          swarmControl.setTitle(input.boardId, input.title);
          return { content: `Set title for board ${input.boardId}: "${input.title}".` };
        },
      });

      editor.add({
        name: "swarm_task",
        description:
          "Create, update, or list structured tasks on a Swarm board (tracks id, title, assignee, status, summary).",
        input: {
          type: "object",
          properties: {
            boardId: { type: "string", description: "The Swarm board identifier." },
            op: {
              type: "string",
              enum: ["create", "update", "list"],
              description: "Task operation to perform.",
            },
            id: { type: "string", description: "Task ID (required for create/update)." },
            title: { type: "string", description: "Short task title (for create/update)." },
            assignee: { type: "string", description: "Optional worker name assigned to this task." },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "done", "failed", "blocked"],
              description: "Task status.",
            },
            summary: { type: "string", description: "Optional completion summary or blocker detail." },
          },
          required: ["boardId", "op"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            boardId: string;
            op: "create" | "update" | "list";
            id?: string;
            title?: string;
            assignee?: string;
            status?: SwarmTaskStatus;
            summary?: string;
          };
          if (input.op === "list") {
            const tasks = await listSwarmTasks(ctx.storage, input.boardId);
            if (tasks.length === 0) return { content: "(no structured tasks on board)" };
            return {
              content: tasks
                .map(
                  (t) =>
                    `- ${t.id} [${t.status}]${t.assignee ? ` (@${t.assignee})` : ""}: ${t.title}${t.summary ? ` — ${t.summary}` : ""}`,
                )
                .join("\n"),
            };
          }
          if (!input.id) return { content: `Task id is required for op="${input.op}".` };
          const caller = resolveBoardCaller(input.boardId, context?.sessionID);
          if (!caller) {
            return {
              content: `Blocked: session "${context?.sessionID}" is not a member of board "${input.boardId}".`,
            };
          }
          if (caller.kind === "worker") {
            if (input.op === "create") {
              return {
                content: `Blocked: worker "${caller.name}" cannot create new board tasks; only the coordinator can create tasks.`,
              };
            }
            if (input.assignee && normalizeCallerName(input.assignee) !== normalizeCallerName(caller.name)) {
              return {
                content: `Blocked: worker "${caller.name}" cannot reassign task "${input.id}" to "${input.assignee}".`,
              };
            }
          }
          if (input.op === "update") {
            const existing = (await listSwarmTasks(ctx.storage, input.boardId)).find(
              (t) => t.id === input.id,
            );
            if (!existing) {
              return { content: `Task "${input.id}" not found on board ${input.boardId}.` };
            }
            if (
              caller.kind === "worker" &&
              existing.assignee &&
              normalizeCallerName(existing.assignee) !== normalizeCallerName(caller.name)
            ) {
              return {
                content: `Blocked: worker "${caller.name}" cannot update task "${input.id}" assigned to "${existing.assignee}".`,
              };
            }
          }
          const updated = await upsertSwarmTask(ctx.storage, input.boardId, {
            id: input.id,
            title: input.title,
            assignee:
              caller.kind === "worker" && !input.assignee
                ? caller.name
                : input.assignee,
            status: input.status,
            summary: input.summary,
          });
          if (caller.kind === "worker") {
            swarmControl.touchMember(input.boardId, caller.name);
          }
          return {
            content: `Task ${updated.id} [${updated.status}]${updated.assignee ? ` (@${updated.assignee})` : ""}: ${updated.title}`,
          };
        },
      });

      editor.add({
        name: "orchestra_status",
        description:
          "Inspect active and recent opencode-orchestra background runs (status and latest progress).",
        input: {
          type: "object",
          properties: {
            runID: {
              type: "string",
              description: "Optional specific runID to inspect.",
            },
          },
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = (rawInput ?? {}) as { runID?: string };
          const formatLiveness = (r: { startedAt: number; updatedAt: number }) => {
            const now = Date.now();
            const elapsedSec = Math.max(0, Math.round((now - r.startedAt) / 1000));
            const staleSec = Math.max(0, Math.round((now - r.updatedAt) / 1000));
            return `elapsed=${elapsedSec}s lastUpdate=${staleSec}s ago`;
          };
          if (input.runID) {
            const rec = runRegistry.get(input.runID);
            if (!rec) return { content: `Run not found: ${input.runID}` };
            if (context?.sessionID && rec.sessionID !== context.sessionID) {
              return {
                content: `Blocked: run ${input.runID} belongs to a different session.`,
              };
            }
            return {
              content: `${rec.runID} [${rec.role}] status=${rec.status} ${formatLiveness(rec)} progress="${rec.progress}"`,
            };
          }
          const list = runRegistry.list(context?.sessionID);
          if (list.length === 0) {
            return { content: "(no orchestra runs recorded for this session)" };
          }
          return {
            content: list
              .map(
                (r) =>
                  `- ${r.runID} [${r.role}] status=${r.status} ${formatLiveness(r)} progress="${r.progress}"`,
              )
              .join("\n"),
          };
        },
      });

      editor.add({
        name: "orchestra_cancel",
        description:
          "Cancel an active opencode-orchestra background run by runID.",
        input: {
          type: "object",
          properties: {
            runID: {
              type: "string",
              description: "The runID returned when the pipeline was dispatched.",
            },
          },
          required: ["runID"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as { runID: string };
          const rec = runRegistry.get(input.runID);
          if (context?.sessionID && rec && rec.sessionID !== context.sessionID) {
            return {
              content: `Blocked: run ${input.runID} belongs to a different session and cannot be cancelled by this caller.`,
            };
          }
          const cancelled = runRegistry.cancel(input.runID);
          return {
            content: cancelled
              ? `Cancelled ${input.runID}.`
              : `Run ${input.runID} is not active or was not found.`,
          };
        },
      });
    });
    if (toolReg) registrations.push(toolReg);

    if (typeof (ctx as any).tool?.hook === "function") {
      const toolBeforeReg = await (ctx as any).tool.hook(
        "execute.before",
        async (event: { sessionID?: string; tool?: string }) => {
          if (!event?.sessionID || !event?.tool) return;
          if (isReadOnlySession(event.sessionID) && isReadOnlyBlockedTool(event.tool)) {
            throw new Error(
              `[Orchestra Read-Only Guard] Tool "${event.tool}" is blocked in read-only session ${event.sessionID}.`,
            );
          }
          const normalizedTool = event.tool.trim().toLowerCase();
          const isBoardHandoffTool =
            normalizedTool === "swarm_board_post" ||
            normalizedTool === "swarm_board_read" ||
            normalizedTool === "swarm_wait_check" ||
            normalizedTool === "swarm_board_head" ||
            normalizedTool === "swarm_task";
          const turnState = recordWorkerTurn(event.sessionID);
          if (turnState?.exceeded && !isBoardHandoffTool) {
            throw new Error(
              `[Orchestra Turn-Limit Guard] Session ${event.sessionID} exceeded maxTurns (${turnState.maxTurns}). Finalize and report now.`,
            );
          }
          if (isExplorationTool(event.tool)) {
            const expState = recordExplorationCall(event.sessionID);
            if (expState?.exceeded) {
              throw new Error(
                `[Orchestra Exploration Budget] Session ${event.sessionID} exceeded exploration cap (${expState.maxCalls}). Synthesize and finalize now.`,
              );
            }
          }
        },
      );
      if (toolBeforeReg) registrations.push(toolBeforeReg);
    } else {
      console.warn(JSON.stringify({ level: "warn", event: "orchestra.hook_unavailable", hook: "tool.execute.before", detail: "read-only/turn-limit guards disabled on this host" }));
    }

    if (typeof (ctx as any).skill?.transform === "function") {
      const skillReg = await (ctx as any).skill.transform((editor: any) => {
        for (const skill of ORCHESTRA_SKILLS) {
          editor.add(skill);
        }
      });
      if (skillReg) registrations.push(skillReg);
    } else {
      console.warn(JSON.stringify({ level: "warn", event: "orchestra.hook_unavailable", hook: "skill.transform", detail: "orchestra skills not registered on this host" }));
    }

    if (typeof ctx.session.hook === "function") {
      const ctxHookReg = await ctx.session.hook("context", async (event: any) => {
        await applyContextHook(event, ctx.storage);
      });
      if (ctxHookReg) registrations.push(ctxHookReg);

      const idleHookReg = await ctx.session.hook("experimental.idle", async (event: any) => {
        clearCoordinatorOnIdle(event.sessionID);
        await applyIdleParkGuardHook(event, ctx.storage, ctx.session as any);
      });
      if (idleHookReg) registrations.push(idleHookReg);

      const compactionHookReg = await ctx.session.hook("compaction", async (event: any) => {
        const activeRuns = runRegistry
          .list(event.sessionID)
          .filter((r) => r.status === "running");
        const swarmMeta = getSwarmWorkerMeta(event.sessionID);
        const notes: string[] = [];
        if (activeRuns.length > 0) {
          notes.push(
            `Active Orchestra runs: ${activeRuns.map((r) => `${r.runID} (${r.role}: ${r.progress})`).join("; ")}.`,
          );
        }
        if (swarmMeta) {
          notes.push(
            `Active Swarm worker identity: workerId="${swarmMeta.workerId}", boardId="${swarmMeta.boardId}", lastSeenSeq=${swarmMeta.lastSeenSeq}.`,
          );
        }
        if (notes.length > 0 && Array.isArray(event.system)) {
          event.system.push({
            type: "text",
            text: `[Orchestra Compaction Preservation]\n${notes.join("\n")}`,
          });
        }
      });
      if (compactionHookReg) registrations.push(compactionHookReg);

      const retryHookReg = await ctx.session.hook("retry", async (event: any) => {
        if (!getSwarmWorkerMeta(event.sessionID)) return;
        const attempt = typeof event.attempt === "number" ? event.attempt : 1;
        if (attempt <= 2) {
          event.decision = { retry: true, delay: attempt * 1000 };
        }
      });
      if (retryHookReg) registrations.push(retryHookReg);
    } else {
      console.warn(JSON.stringify({ level: "warn", event: "orchestra.hook_unavailable", hook: "session.hook", detail: "context/idle/compaction guards disabled on this host" }));
    }

    return async () => {
      runRegistry.cancelAll();
      await swarmControl.killAll().catch((err) => {
        console.warn(JSON.stringify({ level: "warn", event: "orchestra.cleanup_error", step: "swarmControl.killAll", error: err instanceof Error ? err.message : String(err) }));
      });
      for (const registration of registrations) {
        await registration.dispose().catch((err) => {
          console.warn(JSON.stringify({ level: "warn", event: "orchestra.cleanup_error", step: "registration.dispose", error: err instanceof Error ? err.message : String(err) }));
        });
      }
      resetSessionRegistry();
    };
  },
});
