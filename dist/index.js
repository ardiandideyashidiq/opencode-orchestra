import { Plugin } from "@opencode/plugin";
import { checkPeerWait, getBoardHead, postToBoard, readBoard, } from "./board.js";
import { parseBoostArgs, parseModelRef, parseSwarmArgs, parseTeamworkArgs, } from "./parser.js";
import { runBoostPipeline } from "./pipeline.js";
import { runSwarmPipeline } from "./swarm.js";
import { runTeamworkPipeline, } from "./teamwork.js";
import { advanceSwarmWorkerOnOwnPost, applyContextHook, applyIdleParkGuardHook, clearCoordinatorOnIdle, getSwarmWorkerSession, markSwarmWorkerRead, registerCoordinatorSession, resetSessionRegistry, unregisterCoordinatorSession, } from "./session-registry.js";
function clampInt(value, min, max, fallback) {
    if (typeof value === "number" && Number.isFinite(value)) {
        return Math.max(min, Math.min(max, Math.floor(value)));
    }
    return fallback;
}
function readPluginConfig(options) {
    const cfg = (options ?? {});
    const defaultMode = cfg.defaultMode === "coder" || cfg.defaultMode === "investigate"
        ? cfg.defaultMode
        : "auto";
    const teamworkDefaultMode = cfg.teamworkDefaultMode === "swe" ||
        cfg.teamworkDefaultMode === "review" ||
        cfg.teamworkDefaultMode === "colosseum" ||
        cfg.teamworkDefaultMode === "discover" ||
        cfg.teamworkDefaultMode === "audit"
        ? cfg.teamworkDefaultMode
        : "auto";
    const swarmDefaultMode = cfg.swarmDefaultMode === "fanout" || cfg.swarmDefaultMode === "pipeline"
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
function formatBoostOutput(result) {
    const pipelineName = result.mode === "coder" ? "DeepCoder" : "DeepInvestigator";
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
function formatTeamworkOutput(result) {
    const trackLabel = result.mode === "swe"
        ? "SWE Light"
        : result.mode === "review"
            ? "Review Track"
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
        "---",
        "## Gate & Review Summary",
        result.gateSummary,
    ].join("\n");
}
function formatSwarmOutput(result) {
    const modeLabel = result.mode === "pipeline" ? "Pipeline Conductor" : "Swarm Orchestrator";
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
        const pluginCfg = readPluginConfig(ctx.options);
        const registrations = [];
        const formatModelSpec = (ref) => ref ? `${ref.providerID}/${ref.id}` : undefined;
        const cmdReg = await ctx.command.transform((editor) => {
            editor.add({
                name: "boost",
                description: "Run multi-agent deep reasoning (Layer 0 + adversarial improvement + orchestrator verification) using the active model.",
                execute: async ({ sessionID, prompt, delivery }) => {
                    const parsed = parseBoostArgs(prompt.text ?? "");
                    const baseArgs = {
                        ...(parsed.task ? { task: parsed.task } : {}),
                        mode: parsed.mode === "auto" ? pluginCfg.defaultMode : parsed.mode,
                        rounds: parsed.rounds ?? pluginCfg.improvementRounds,
                        ...(formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride)
                            ? {
                                model: formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride),
                            }
                            : {}),
                    };
                    if (parsed.task) {
                        registerCoordinatorSession(sessionID, "boost");
                    }
                    await ctx.session.prompt({
                        ...prompt,
                        sessionID,
                        text: parsed.task
                            ? [
                                "You are the **Boost Orchestrator**.",
                                "Immediately invoke the `boost` tool (do not solve the task manually first) using the base arguments below:",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                                "",
                                "### Rules for `task` and `additionalContext`",
                                "- Keep `task` **verbatim** as provided above (do not rephrase or inject your own solution).",
                                "- **First turn**: omit `additionalContext`.",
                                "- **Follow-up turn**: include `additionalContext` summarizing only the relevant facts, decisions, file paths, or constraints from earlier turns that the worker needs to understand `task` (do not include your own proposed solution).",
                                "- Present the verified result clearly to the user after the tool completes.",
                            ].join("\n")
                            : [
                                "You are the **Boost Orchestrator**.",
                                "The user invoked `/boost` without an inline task.",
                                "- If earlier turns in this conversation contain a clear pending task or request, immediately invoke the `boost` tool with `task` capturing that request verbatim, `additionalContext` summarizing the relevant prior-turn context, and the base options below.",
                                "- Otherwise, briefly show the usage: `/boost [--coder | --investigate] [--rounds=N] [--model=provider/model] <task>`.",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                            ].join("\n"),
                        delivery,
                    });
                },
            });
            editor.add({
                name: "teamwork",
                description: "Run role-based Teamwork multi-agent orchestration (SWE Light, Review Track, Audit Track, Duo Discovery, or Colosseum + Verifier + Judge).",
                execute: async ({ sessionID, prompt, delivery }) => {
                    const parsed = parseTeamworkArgs(prompt.text ?? "");
                    const baseArgs = {
                        ...(parsed.task ? { task: parsed.task } : {}),
                        mode: parsed.mode === "auto"
                            ? pluginCfg.teamworkDefaultMode
                            : parsed.mode,
                        qaRounds: parsed.qaRounds ?? pluginCfg.teamworkQaRounds,
                        workers: parsed.workers ?? pluginCfg.teamworkWorkers,
                        ...(formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride)
                            ? {
                                model: formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride),
                            }
                            : {}),
                    };
                    if (!parsed.task) {
                        await ctx.session.prompt({
                            ...prompt,
                            sessionID,
                            text: [
                                "You are the **Teamwork Orchestrator**.",
                                "The user invoked `/teamwork` without an inline task.",
                                "- If earlier turns in this conversation contain a clear pending task, invoke the `teamwork` tool with `task` verbatim, `additionalContext` summarizing relevant prior-turn context, and the base options below.",
                                "- Otherwise, briefly show the usage: `/teamwork [--swe | --review | --audit | --discover | --colosseum] [--qa-rounds=N] [--workers=N] [--no-interview] [--model=provider/model] <task>`.",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                            ].join("\n"),
                            delivery,
                        });
                        return;
                    }
                    registerCoordinatorSession(sessionID, "teamwork");
                    await ctx.session.prompt({
                        ...prompt,
                        sessionID,
                        text: parsed.skipInterview
                            ? [
                                "You are the **Teamwork Orchestrator**.",
                                "Immediately invoke the `teamwork` tool (do not solve the task manually first) using the base arguments below:",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                                "Keep `task` verbatim. On follow-up turns, include `additionalContext` summarizing relevant prior-turn context (without injecting your own solution). Then present the verified result clearly to the user.",
                            ].join("\n")
                            : [
                                "You are the **Teamwork Orchestrator**.",
                                "Before dispatching workers, conduct a brief upfront **scoping interview** (2–4 concise multiple-choice/clarifying questions about scope, constraints, and acceptance criteria) using the `question` tool (unless the task is already 100% unambiguous).",
                                "Once the user answers, immediately invoke the `teamwork` tool with the base arguments below plus `scopingContext` (their answers) and, on follow-up turns, `additionalContext` summarizing relevant prior-turn context. Keep `task` verbatim:",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                            ].join("\n"),
                        delivery,
                    });
                },
            });
            editor.add({
                name: "swarm",
                description: "Run parallel Swarm multi-agent orchestration (Swarm Orchestrator fan-out or Pipeline Conductor multi-stage + Blackboard + Synthesizer).",
                execute: async ({ sessionID, prompt, delivery }) => {
                    const parsed = parseSwarmArgs(prompt.text ?? "");
                    const baseArgs = {
                        ...(parsed.task ? { task: parsed.task } : {}),
                        mode: parsed.mode === "auto"
                            ? pluginCfg.swarmDefaultMode
                            : parsed.mode,
                        workers: parsed.workers ?? pluginCfg.swarmWorkers,
                        ...(parsed.useWorktree ? { useWorktree: true } : {}),
                        ...(formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride)
                            ? {
                                model: formatModelSpec(parsed.modelOverride ?? pluginCfg.modelOverride),
                            }
                            : {}),
                    };
                    if (parsed.task) {
                        registerCoordinatorSession(sessionID, "swarm");
                    }
                    await ctx.session.prompt({
                        ...prompt,
                        sessionID,
                        text: parsed.task
                            ? [
                                "You are the **Swarm Orchestrator**.",
                                "Immediately invoke the `swarm` tool (do not solve the task manually first) using the base arguments below:",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                                "Keep `task` verbatim. On follow-up turns, include `additionalContext` summarizing relevant prior-turn context (without injecting your own solution). Then present the verified result clearly to the user.",
                            ].join("\n")
                            : [
                                "You are the **Swarm Orchestrator**.",
                                "The user invoked `/swarm` without an inline task.",
                                "- If earlier turns in this conversation contain a clear pending task, invoke the `swarm` tool with `task` verbatim, `additionalContext` summarizing relevant prior-turn context, and the base options below.",
                                "- Otherwise, briefly show the usage: `/swarm [--fanout | --pipeline] [--workers=N] [--worktree] [--model=provider/model] <task>`.",
                                "```json",
                                JSON.stringify(baseArgs, null, 2),
                                "```",
                            ].join("\n"),
                        delivery,
                    });
                },
            });
        });
        if (cmdReg)
            registrations.push(cmdReg);
        const toolReg = await ctx.tool.transform((editor) => {
            editor.add({
                name: "boost",
                description: "Run the multi-agent Boost deep-reasoning pipeline (DeepCoder / DeepInvestigator + adversarial Improvement Worker + Orchestrator spot-check) on a complex task using the session's active model.",
                input: {
                    type: "object",
                    properties: {
                        task: {
                            type: "string",
                            description: "The complex coding, debugging, refactoring, or investigation task (verbatim).",
                        },
                        additionalContext: {
                            type: "string",
                            description: "Optional relevant context from earlier turns or prior progress (omit on first turn; do not inject your own solution).",
                        },
                        continueSessionID: {
                            type: "string",
                            description: "Optional existing worker session ID to continue instead of spawning a fresh Layer 0 session.",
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
                    const input = rawInput;
                    try {
                        const result = await runBoostPipeline(ctx.session, {
                            sessionID: context.sessionID,
                            task: input.task,
                            additionalContext: input.additionalContext,
                            continueSessionID: input.continueSessionID,
                            mode: input.mode ?? pluginCfg.defaultMode,
                            improvementRounds: input.rounds ?? pluginCfg.improvementRounds,
                            maxExtraVerificationRounds: pluginCfg.maxExtraVerificationRounds,
                            modelOverride: parseModelRef(input.model) ?? pluginCfg.modelOverride,
                            signal: context.signal,
                            onProgress: async (status) => {
                                await context.progress({ status });
                            },
                        });
                        return {
                            content: formatBoostOutput(result),
                        };
                    }
                    finally {
                        unregisterCoordinatorSession(context.sessionID);
                    }
                },
            });
            editor.add({
                name: "teamwork",
                description: "Run role-based Teamwork orchestration: SWE Light (Implementer -> parallel Gate Reviewer & Critic -> QA fix loop), Review Track (parallel Reviewer & Critic -> Track Synthesizer), Audit Track (Forensic + Victory Auditors -> Synthesizer), Duo Discovery (Explorer + Empirical Challenger -> Knowledge Curator), or Colosseum (competing contenders -> independent Verifier -> Judge).",
                input: {
                    type: "object",
                    properties: {
                        task: {
                            type: "string",
                            description: "The engineering, review, audit, discovery, or architecture comparison task (verbatim).",
                        },
                        additionalContext: {
                            type: "string",
                            description: "Optional relevant context from earlier conversation turns.",
                        },
                        mode: {
                            type: "string",
                            enum: ["auto", "swe", "review", "audit", "discover", "colosseum"],
                            description: "Teamwork track: auto (default), swe, review, audit, discover, or colosseum.",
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
                    const input = rawInput;
                    try {
                        const result = await runTeamworkPipeline(ctx.session, {
                            sessionID: context.sessionID,
                            task: input.task,
                            additionalContext: input.additionalContext,
                            mode: input.mode ?? pluginCfg.teamworkDefaultMode,
                            maxQaRounds: input.qaRounds ?? pluginCfg.teamworkQaRounds,
                            workers: input.workers ?? pluginCfg.teamworkWorkers,
                            scopingContext: input.scopingContext,
                            storage: ctx.storage,
                            modelOverride: parseModelRef(input.model) ?? pluginCfg.modelOverride,
                            signal: context.signal,
                            onProgress: async (status) => {
                                await context.progress({ status });
                            },
                        });
                        return {
                            content: formatTeamworkOutput(result),
                        };
                    }
                    finally {
                        unregisterCoordinatorSession(context.sessionID);
                    }
                },
            });
            editor.add({
                name: "swarm",
                description: "Run parallel Swarm orchestration: partitions a task into independent slices executed concurrently by isolated Swarm Workers, tracks status on a Swarm Blackboard, optionally runs a Pipeline Critique stage, and consolidates via a Synthesizer.",
                input: {
                    type: "object",
                    properties: {
                        task: {
                            type: "string",
                            description: "The task to partition and execute across parallel Swarm Workers (verbatim).",
                        },
                        additionalContext: {
                            type: "string",
                            description: "Optional relevant context from earlier conversation turns.",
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
                    const input = rawInput;
                    try {
                        const result = await runSwarmPipeline(ctx.session, {
                            sessionID: context.sessionID,
                            task: input.task,
                            additionalContext: input.additionalContext,
                            mode: input.mode ?? pluginCfg.swarmDefaultMode,
                            workers: input.workers ?? pluginCfg.swarmWorkers,
                            useWorktree: input.useWorktree ?? false,
                            storage: ctx.storage,
                            worktree: ctx.worktree,
                            modelOverride: parseModelRef(input.model) ?? pluginCfg.modelOverride,
                            signal: context.signal,
                            onProgress: async (status) => {
                                await context.progress({ status });
                            },
                        });
                        return {
                            content: formatSwarmOutput(result),
                        };
                    }
                    finally {
                        unregisterCoordinatorSession(context.sessionID);
                    }
                },
            });
            editor.add({
                name: "swarm_board_post",
                description: "Post a message or finding to the shared Swarm message board for peer workers and the Synthesizer.",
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
                            description: "Optional channel name (default 'general', e.g. 'findings', 'blockers', 'handoffs').",
                        },
                        message: {
                            type: "string",
                            description: "Concise status, finding, or blocker to share. Supports @worker-N mentions.",
                        },
                    },
                    required: ["boardId", "author", "message"],
                    additionalProperties: false,
                },
                execute: async (rawInput) => {
                    const input = rawInput;
                    const post = await postToBoard(ctx.storage, input.boardId, {
                        author: input.author,
                        to: input.to,
                        channel: input.channel,
                        message: input.message,
                    });
                    advanceSwarmWorkerOnOwnPost(input.boardId, input.author, post.seq);
                    return {
                        content: `Posted #${post.seq} to board ${input.boardId}${post.channel ? ` (#${post.channel})` : ""}.`,
                    };
                },
            });
            editor.add({
                name: "swarm_board_read",
                description: "Read messages from the shared Swarm message board.",
                input: {
                    type: "object",
                    properties: {
                        boardId: {
                            type: "string",
                            description: "The Swarm board identifier provided in your prompt.",
                        },
                        workerId: {
                            type: "string",
                            description: "Optional worker ID (e.g. worker-1) to advance your read cursor.",
                        },
                        channel: {
                            type: "string",
                            description: "Optional channel filter (e.g. 'general', 'findings', 'blockers').",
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
                execute: async (rawInput, context) => {
                    const input = rawInput;
                    const posts = await readBoard(ctx.storage, input.boardId, input.afterSeq ?? 0, input.channel);
                    if (posts.length > 0 && !input.channel) {
                        const latestSeq = Math.max(...posts.map((p) => p.seq));
                        const effectiveWorkerId = input.workerId ??
                            (getSwarmWorkerSession(context.sessionID)?.boardId === input.boardId
                                ? getSwarmWorkerSession(context.sessionID)?.workerId
                                : undefined);
                        if (effectiveWorkerId) {
                            markSwarmWorkerRead(input.boardId, effectiveWorkerId, latestSeq);
                        }
                    }
                    if (posts.length === 0) {
                        return { content: "(no new posts on board)" };
                    }
                    return {
                        content: posts
                            .map((p) => `#${p.seq}${p.channel && p.channel !== "general" ? ` [#${p.channel}]` : ""} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`)
                            .join("\n"),
                    };
                },
            });
            editor.add({
                name: "swarm_board_head",
                description: "Lightweight check of the Swarm message board head (latest sequence number, post count, and active authors).",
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
                    const input = rawInput;
                    const head = await getBoardHead(ctx.storage, input.boardId);
                    return {
                        content: JSON.stringify(head),
                    };
                },
            });
            editor.add({
                name: "swarm_wait_check",
                description: "Check for unread peer messages addressed to your workerId or 'all' before finishing or parking.",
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
                execute: async (rawInput) => {
                    const input = rawInput;
                    const status = await checkPeerWait(ctx.storage, input.boardId, input.workerId, input.afterSeq ?? 0);
                    markSwarmWorkerRead(input.boardId, input.workerId, status.latestSeq);
                    if (!status.hasUnreadPeerActivity) {
                        return {
                            content: `No unread peer messages for ${input.workerId} (latestSeq=${status.latestSeq}). Safe to finalize.`,
                        };
                    }
                    const formatted = status.unreadForWorker
                        .map((p) => `#${p.seq} [@${p.author}${p.to ? ` -> @${p.to}` : ""}]: ${p.message}`)
                        .join("\n");
                    return {
                        content: `Unread peer messages for ${input.workerId} (latestSeq=${status.latestSeq}):\n${formatted}`,
                    };
                },
            });
        });
        if (toolReg)
            registrations.push(toolReg);
        if (typeof ctx.session.hook === "function") {
            const ctxHookReg = await ctx.session.hook("context", async (event) => {
                await applyContextHook(event, ctx.storage);
            });
            if (ctxHookReg)
                registrations.push(ctxHookReg);
            const idleHookReg = await ctx.session.hook("experimental.idle", async (event) => {
                clearCoordinatorOnIdle(event.sessionID);
                await applyIdleParkGuardHook(event, ctx.storage, ctx.session);
            });
            if (idleHookReg)
                registrations.push(idleHookReg);
        }
        await ctx.command.reload();
        await ctx.tool.reload();
        return async () => {
            await Promise.allSettled(registrations.map((reg) => reg.dispose()));
            resetSessionRegistry();
        };
    },
});
