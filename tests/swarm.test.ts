import { afterEach, describe, expect, test } from "bun:test";
import plugin from "../src/index.js";
import {
  checkPeerWait,
  createChannel,
  detectBoardStalls,
  getSwarmBoardState,
  listSwarmTasks,
  postToBoard,
  readBoard,
  setSwarmGoal,
  upsertSwarmTask,
  type PluginStorage,
} from "../src/board.js";
import { parseSwarmArgs, parseSwarmSlices } from "../src/parser.js";
import type { BoostSessionClient } from "../src/pipeline.js";
import { runSwarmPipeline } from "../src/swarm.js";
import { createSwarmControlPlane } from "../src/swarm-control.js";
import {
  applyIdleParkGuardHook,
  getSwarmWorkerMeta,
  isReadOnlySession,
  markSwarmWorkerRead,
  registerSwarmWorkerSession,
  resetSessionRegistry,
} from "../src/session-registry.js";

afterEach(() => {
  resetSessionRegistry();
});

describe("parseSwarmArgs", () => {
  test("parses mode, workers, model, and task", () => {
    const parsed = parseSwarmArgs(
      "--pipeline -w 4 --model=anthropic/claude-sonnet-4 Redesign cache layer",
    );
    expect(parsed.mode).toBe("pipeline");
    expect(parsed.workers).toBe(4);
    expect(parsed.modelOverride).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
    });
    expect(parsed.task).toBe("Redesign cache layer");
  });

  test("defaults to auto mode when no flags are provided", () => {
    const parsed = parseSwarmArgs("Audit all API routes");
    expect(parsed.mode).toBe("auto");
    expect(parsed.workers).toBeUndefined();
    expect(parsed.task).toBe("Audit all API routes");
  });
});

describe("parseSwarmSlices", () => {
  test("parses numbered slices and pads with defaults if too few", () => {
    const slices = parseSwarmSlices("1. Auth flow\n2. Database queries", 3, "Audit backend");
    expect(slices).toHaveLength(3);
    expect(slices[0]).toBe("Auth flow");
    expect(slices[1]).toBe("Database queries");
    expect(slices[2]).toContain("Audit backend");
  });

  test("ignores LLM preamble lines when numbered/bulleted slices are present", () => {
    const slices = parseSwarmSlices(
      "Here are 3 distinct focus slices:\n1. Auth token validation\n2. Database connection pooling\n3. Cache invalidation paths",
      3,
      "Audit backend",
    );
    expect(slices).toEqual([
      "Auth token validation",
      "Database connection pooling",
      "Cache invalidation paths",
    ]);
  });
});

describe("runSwarmPipeline", () => {
  test("fanout mode runs parallel workers + blackboard + synthesizer and inherits model", async () => {
    const models: unknown[] = [];
    const parentModel = { providerID: "neko", id: "deepseek-v4.1-flash-1017" };
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { model: parentModel };
      },
      async create(input) {
        counter++;
        models.push(input.model);
        return { id: `sw-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "sw-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Consolidated Swarm Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Output from ${input.sessionID}` }] }];
      },
      async generate(input) {
        if (input.prompt.includes("Partition")) {
          return { text: "1. Slice A\n2. Slice B\n3. Slice C" };
        }
        return { text: "fanout" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-1",
      task: "Analyze latency bottlenecks",
      workers: 3,
    });

    expect(res.mode).toBe("fanout");
    expect(res.workerCount).toBe(3);
    expect(res.succeededWorkers).toBe(3);
    expect(res.failedWorkers).toBe(0);
    expect(res.report).toBe("Consolidated Swarm Synthesis");
    expect(res.blackboard).toContain("3/3 succeeded");
    expect(res.childSessionIDs).toHaveLength(4);
    expect(models).toEqual([parentModel, parentModel, parentModel, parentModel]);
  });

  test("pipeline mode runs Stage 1 workers -> Stage 2 critique -> Stage 3 synthesizer", async () => {
    let counter = 0;
    const titles: string[] = [];

    const fakeClient: BoostSessionClient = {
      async create(input) {
        counter++;
        titles.push(input.title ?? "");
        return { id: `pipe-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "pipe-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Stage 2 Critique Report" }] }];
        }
        if (input.sessionID === "pipe-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Stage 2 Sentinel Report" }] }];
        }
        if (input.sessionID === "pipe-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Final Pipeline Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Worker output ${input.sessionID}` }] }];
      },
      async generate(input) {
        if (input.prompt.includes("Partition")) {
          return { text: "1. Design\n2. Security" };
        }
        return { text: "pipeline" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-2",
      task: "Full audit and redesign of auth",
      mode: "pipeline",
      workers: 2,
    });

    expect(res.mode).toBe("pipeline");
    expect(res.report).toBe("Final Pipeline Synthesis");
    expect(res.blackboard).toContain("Stage 2 (Critique / Verification)");
    expect(titles).toContain("Swarm Pipeline Critique");
    expect(titles).toContain("Swarm Pipeline Sentinel");
    expect(res.childSessionIDs).toHaveLength(5);
  });

  test("survives partial worker failure and records it on the blackboard", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `res-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        if (input.sessionID === "res-2") {
          throw new Error("worker-2 timed out");
        }
      },
      async context(input) {
        if (input.sessionID === "res-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Partial-coverage synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `OK ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "1. A\n2. B\n3. C" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-3",
      task: "Check modules",
      mode: "fanout",
      workers: 3,
    });

    expect(res.succeededWorkers).toBe(2);
    expect(res.failedWorkers).toBe(1);
    expect(res.blackboard).toContain("2/3 succeeded");
    expect(res.blackboard).toContain("worker-2 timed out");
    expect(res.report).toBe("Partial-coverage synthesis");
  });

  test("throws when all swarm workers fail", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `fail-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        throw new Error(`${input.sessionID} boom`);
      },
      async context() {
        return [];
      },
      async generate() {
        return { text: "1. Slice one\n2. Slice two" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-sw-fail",
        task: "Check modules",
        mode: "fanout",
        workers: 2,
      }),
    ).rejects.toThrow("All 2 Swarm Workers failed");
  });

  test("throws aborted error when cancelled mid-flight during workers", async () => {
    const controller = new AbortController();
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `ab-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {
        controller.abort();
      },
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "ok" }] }];
      },
      async generate() {
        return { text: "1. Slice one\n2. Slice two" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-sw-abort",
        task: "Check modules",
        mode: "fanout",
        workers: 2,
        signal: controller.signal,
      }),
    ).rejects.toThrow("Swarm pipeline aborted.");
  });

  test("parses --worktree, seeds shared board, and provisions + cleans up per-worker worktrees", async () => {
    const parsed = parseSwarmArgs("--fanout --worktree --workers=2 Audit src");
    expect(parsed.useWorktree).toBe(true);
    expect(parsed.workers).toBe(2);

    const store = new Map<string, unknown>();
    const fakeStorage = {
      async get(key: string) {
        const value = store.get(key);
        return value === undefined ? undefined : structuredClone(value);
      },
      async set(key: string, value: unknown) {
        store.set(key, structuredClone(value));
      },
      async remove(key: string) {
        store.delete(key);
      },
    };

    const createdWorktrees: string[] = [];
    const removedWorktrees: string[] = [];
    const createInputs: Array<{ parentID?: string; location?: { directory: string } }> = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-1", model: { providerID: "neko", id: "deepseek-v4.1-flash-1017" } };
      },
      async create(input) {
        counter++;
        createInputs.push({ parentID: input.parentID, location: input.location });
        return { id: `wt-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "Worker finding" }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-wt",
      task: "Audit src",
      mode: "fanout",
      workers: 2,
      useWorktree: true,
      storage: fakeStorage,
      worktree: {
        async create(input) {
          const dir = `/tmp/wt/${input.name}`;
          createdWorktrees.push(dir);
          return { directory: dir };
        },
        async remove(input) {
          removedWorktrees.push(input.directory);
        },
      },
    });

    expect(res.worktreesUsed).toBe(2);
    expect(res.boardPostsCount).toBe(1);
    expect(createdWorktrees).toHaveLength(2);
    // Successful runs preserve worktrees for review/merge instead of force-deleting edits
    expect(removedWorktrees).toEqual([]);
    expect(res.report).toContain("Preserved Worker Worktrees");
    expect(res.report).toContain(createdWorktrees[0]);
    // Worker sessions use worktree location (omitting parentID); Synthesizer uses parentID
    expect(createInputs[0].location?.directory).toBe(createdWorktrees[0]);
    expect(createInputs[0].parentID).toBeUndefined();
    expect(createInputs[1].location?.directory).toBe(createdWorktrees[1]);
    expect(createInputs[2].parentID).toBe("parent-sw-wt");
  });

  test("cleans up provisioned worktrees if aborted during provisioning and surfaces fallback on blackboard", async () => {
    const controller = new AbortController();
    const removed: string[] = [];
    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-abort" };
      },
      async create() {
        return { id: "never-called" };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-wt-abort",
        task: "Audit src",
        mode: "fanout",
        workers: 2,
        useWorktree: true,
        signal: controller.signal,
        worktree: {
          async create(input) {
            if (input.name?.endsWith("-w1")) {
              controller.abort();
              return { directory: "/tmp/wt/w1" };
            }
            throw new Error("git worktree failed");
          },
          async remove(input) {
            removed.push(input.directory);
          },
        },
      }),
    ).rejects.toThrow("Swarm pipeline aborted.");

    expect(removed).toEqual(["/tmp/wt/w1"]);
  });

  test("pipeline mode degrades gracefully when Stage 2 Critique fails and surfaces worktree fallback", async () => {
    let counter = 0;
    const removed: string[] = [];
    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-deg" };
      },
      async create() {
        counter++;
        return { id: `deg-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        if (input.sessionID === "deg-3" || input.sessionID === "deg-4") {
          throw new Error("critique worker crashed");
        }
      },
      async context(input) {
        if (input.sessionID === "deg-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Degraded Pipeline Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `OK ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-deg",
      task: "Audit src",
      mode: "pipeline",
      workers: 2,
      useWorktree: true,
      worktree: {
        async create(input) {
          if (input.name?.endsWith("-w2")) {
            throw new Error("worktree limit reached");
          }
          return { directory: `/tmp/wt/${input.name}` };
        },
        async remove(input) {
          removed.push(input.directory);
        },
      },
    });

    expect(res.report).toContain("Degraded Pipeline Synthesis");
    expect(res.report).toContain("Preserved Worker Worktrees");
    expect(res.blackboard).toContain("Failed (continuing to Synthesizer):");
    expect(res.blackboard).toContain("critique worker crashed");
    expect(res.blackboard).toContain("_(shared workspace fallback)_");
    expect(removed).toHaveLength(0);
  });

  test("records shared workspace fallback on blackboard when --worktree is set but projectID is unavailable", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async get() {
        return {};
      },
      async create() {
        counter++;
        return { id: `nopid-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "nopid-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Synthesis OK" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Done ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-no-pid",
      task: "Refactor module",
      mode: "fanout",
      workers: 2,
      useWorktree: true,
    });

    expect(res.worktreesUsed).toBe(0);
    expect(res.blackboard).toContain("_(shared workspace fallback)_");
  });
});

function createMemoryStorage(): PluginStorage {
  const store = new Map<string, unknown>();
  return {
    async get(key: string) {
      const value = store.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    async set(key: string, value: unknown) {
      store.set(key, structuredClone(value));
    },
    async remove(key: string) {
      store.delete(key);
    },
  };
}

describe("Swarm orchestration improvements (tasks, threads, stall detection, shared-workspace safety)", () => {
  test("shared-workspace Stage 1 workers (useWorktree=false) are read-only, seed structured tasks, and pass board log to Stage 2", async () => {
    const storage = createMemoryStorage();
    const workerReadOnlyStates: boolean[] = [];
    const stage2Prompts: string[] = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `sw-ro-${counter}` };
      },
      async prompt(input) {
        if (input.sessionID === "sw-ro-1" || input.sessionID === "sw-ro-2") {
          workerReadOnlyStates.push(isReadOnlySession(input.sessionID));
        }
        if (input.sessionID === "sw-ro-3" || input.sessionID === "sw-ro-4") {
          stage2Prompts.push(input.text);
        }
        return {};
      },
      async wait(input) {
        if (input.sessionID === "sw-ro-2") {
          throw new Error("slice-2 boom");
        }
      },
      async context(input) {
        if (input.sessionID === "sw-ro-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Final Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Output ${input.sessionID}` }] }];
      },
      async generate(input) {
        if (input.prompt.includes("Partition")) {
          return { text: "1. Auth module\n2. Billing module" };
        }
        return { text: "pipeline" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-ro",
      task: "Audit auth and billing",
      mode: "pipeline",
      workers: 2,
      useWorktree: false,
      storage,
    });

    expect(workerReadOnlyStates).toEqual([true, true]);
    const state = await getSwarmBoardState(storage, res.boardId);
    expect(state?.goal).toBe("Audit auth and billing");
    expect(state?.tasks).toHaveLength(2);
    expect(state?.tasks[0]).toMatchObject({ id: "worker-1", status: "done", assignee: "worker-1" });
    expect(state?.tasks[1]).toMatchObject({ id: "worker-2", status: "failed", assignee: "worker-2" });
    expect(stage2Prompts).toHaveLength(2);
    expect(stage2Prompts[0]).toContain("<shared_board_log>");
    expect(stage2Prompts[1]).toContain("<shared_board_log>");
  });

  test("board supports replyTo threading, persisted goal/tasks, and detectBoardStalls", async () => {
    const storage = createMemoryStorage();
    await setSwarmGoal(storage, "b-stalls", "Ship v2 auth");
    await upsertSwarmTask(storage, "b-stalls", {
      id: "t-1",
      title: "Implement JWT verify",
      assignee: "backend",
      status: "in_progress",
    });
    const t1Updated = await upsertSwarmTask(storage, "b-stalls", {
      id: "t-1",
      status: "done",
      summary: "Verified with unit tests",
    });
    expect(t1Updated.status).toBe("done");
    expect(t1Updated.summary).toBe("Verified with unit tests");

    const p1 = await postToBoard(storage, "b-stalls", {
      author: "coordinator",
      to: "backend",
      message: "Check token expiry",
    });
    const p2 = await postToBoard(storage, "b-stalls", {
      author: "worker-a",
      to: "backend",
      replyTo: p1.seq,
      message: "@backend please confirm clock skew",
    });
    const posts = await readBoard(storage, "b-stalls", 0);
    expect(posts[1]?.replyTo).toBe(p1.seq);
    expect(p2.seq).toBe(2);

    const now = 1_000_000;
    const warnings = await detectBoardStalls(
      storage,
      "b-stalls",
      [
        { name: "backend", status: "waiting", lastActivityAt: now - 10_000 },
        { name: "frontend", status: "working", lastActivityAt: now - 200_000 },
        { name: "qa", status: "failed", lastError: "rate limit" },
      ],
      { now, silentThresholdMs: 120_000 },
    );
    expect(warnings.map((w) => w.kind).sort()).toEqual([
      "failed_worker",
      "silent_worker",
      "unanswered_mention",
    ]);
    expect(warnings.find((w) => w.kind === "unanswered_mention")?.detail).toContain("#2");
  });

  test("notifyMentions advances lastSeenSeq to prevent duplicate park-guard wakes and setTitle persists goal", async () => {
    const storage = createMemoryStorage();
    let count = 0;
    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const client: any = {
      async create() {
        return { id: `ctl-${++count}` };
      },
      async prompt() {},
      async wait() {},
      async context() {
        return [];
      },
      async generate() {
        return { text: "" };
      },
      async synthetic(input: { sessionID: string; text: string }) {
        synthetics.push(input);
      },
    };
    const control = createSwarmControlPlane(client, storage);
    control.setTitle("b-persist", "Migrate storage layer");
    const member = await control.spawn({
      parentSessionID: "coord-1",
      boardId: "b-persist",
      name: "alpha",
      brief: "Audit storage",
    });
    // Wait for initial spawn prompt/wait microtask to park worker in waiting
    await new Promise((r) => setTimeout(r, 10));

    const mentionPost = await postToBoard(storage, "b-persist", {
      author: "coordinator",
      to: "alpha",
      message: "Check edge case",
    });
    const woken = await control.notifyMentions("b-persist", mentionPost);
    expect(woken).toEqual(["alpha"]);

    // Park-guard must NOT double-deliver mentionPost because notifyMentions advanced lastSeenSeq
    const parkedAgain = await applyIdleParkGuardHook(
      { sessionID: member.sessionID },
      storage,
      client,
    );
    expect(parkedAgain).toBe(false);

    // A fresh control plane instance reads persisted goal from storage
    const freshControl = createSwarmControlPlane(client, storage);
    const st = await freshControl.status("b-persist");
    expect(st.title).toBe("Migrate storage layer");
    await control.killAll();
  });

  test("swarm_task, swarm_board_status, and swarm_wait_check integrate end-to-end", async () => {
    const storage = createMemoryStorage();
    const tools = new Map<string, { execute: (input: any, ctx?: any) => Promise<{ content: string }> }>();
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const fakeCtx: any = {
      options: {},
      location: { directory: "/tmp/proj" },
      storage,
      session: {
        async get() {
          return { model: { providerID: "test", id: "m1" } };
        },
        async create() {
          return { id: "w-sess-1" };
        },
        async prompt() {},
        async wait() {
          await workerGate;
        },
        async context() {
          return [];
        },
        async generate() {
          return { text: "" };
        },
        async synthetic() {},
      },
      command: { async transform() { return { dispose: async () => {} }; } },
      tool: {
        async transform(cb: (editor: any) => void) {
          cb({
            add(def: { name: string; execute: (input: any, ctx?: any) => Promise<{ content: string }> }) {
              tools.set(def.name, def);
            },
          });
          return { dispose: async () => { tools.clear(); } };
        },
      },
    };

    const cleanup = await plugin.setup(fakeCtx);
    try {
      // Spawn a worker on board "b-e2e"
      await tools.get("swarm_spawn")!.execute(
        { boardId: "b-e2e", name: "worker-1", brief: "Analyze routes", title: "API Audit" },
        { sessionID: "coord-e2e" },
      );

      // Coordinator creates a task
      const created = await tools.get("swarm_task")!.execute(
        { boardId: "b-e2e", op: "create", id: "route-auth", title: "Audit /auth", assignee: "worker-1", status: "in_progress" },
        { sessionID: "coord-e2e" },
      );
      expect(created.content).toContain("Task route-auth [in_progress] (@worker-1)");

      // Worker cannot create tasks, but can update its own task
      const workerCreateBlocked = await tools.get("swarm_task")!.execute(
        { boardId: "b-e2e", op: "create", id: "rogue", title: "Rogue" },
        { sessionID: "w-sess-1" },
      );
      expect(workerCreateBlocked.content).toContain("Blocked:");

      const workerUpdated = await tools.get("swarm_task")!.execute(
        { boardId: "b-e2e", op: "update", id: "route-auth", status: "done", summary: "No issues" },
        { sessionID: "w-sess-1" },
      );
      expect(workerUpdated.content).toContain("Task route-auth [done]");

      // Register worker cursor at seq=1, post seq=2, verify swarm_wait_check defaults afterSeq to lastSeenSeq
      registerSwarmWorkerSession("w-sess-1", "b-e2e", "worker-1", 1);
      await tools.get("swarm_board_post")!.execute(
        { boardId: "b-e2e", author: "coordinator", to: "worker-1", replyTo: 1, message: "Double check rate limits" },
        { sessionID: "coord-e2e" },
      );
      const waitRes = await tools.get("swarm_wait_check")!.execute(
        { boardId: "b-e2e", workerId: "worker-1" },
        { sessionID: "w-sess-1" },
      );
      expect(waitRes.content).toContain("(replyTo=#1)");
      expect(waitRes.content).toContain("Double check rate limits");
      expect(waitRes.content).not.toContain("#1 [@coordinator");

      const statusRes = await tools.get("swarm_board_status")!.execute({ boardId: "b-e2e" });
      expect(statusRes.content).toContain('title="API Audit"');
      expect(statusRes.content).toContain("channels=main");
      expect(statusRes.content).toContain("### Tasks");
      expect(statusRes.content).toContain("route-auth");

      const tasks = await listSwarmTasks(storage, "b-e2e");
      expect(tasks).toHaveLength(1);

      // Coordinator update on non-existent task returns not found rather than creating
      const missingUpdate = await tools.get("swarm_task")!.execute(
        { boardId: "b-e2e", op: "update", id: "nonexistent-task", status: "done" },
        { sessionID: "coord-e2e" },
      );
      expect(missingUpdate.content).toContain("not found");

      // Worker cannot reassign task to another worker
      const workerReassignBlocked = await tools.get("swarm_task")!.execute(
        { boardId: "b-e2e", op: "update", id: "route-auth", assignee: "worker-2" },
        { sessionID: "w-sess-1" },
      );
      expect(workerReassignBlocked.content).toContain("Blocked:");
    } finally {
      releaseWorker();
      await cleanup?.();
    }
  });

  test("swarm_spawn worktree fallback enforces read-only, replyTo wakes parent author, and @#channel stalls are detected", async () => {
    const storage = createMemoryStorage();
    let count = 0;
    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const client: any = {
      async get() {
        return { projectID: "proj-wt" };
      },
      async create() {
        return { id: `wt-fb-${++count}` };
      },
      async prompt() {},
      async wait() {},
      async context() {
        return [];
      },
      async generate() {
        return { text: "" };
      },
      async synthetic(input: { sessionID: string; text: string }) {
        synthetics.push(input);
      },
    };
    const failingWorktree: any = {
      async create() {
        throw new Error("git worktree locked");
      },
      async remove() {},
    };
    const control = createSwarmControlPlane(client, storage, failingWorktree);
    const member = await control.spawn({
      parentSessionID: "coord-wt",
      boardId: "b-wt-fb",
      name: "alpha",
      brief: "Audit auth",
      useWorktree: true,
      channels: ["security"],
    });
    expect(member.worktreeFallback).toBe(true);
    expect(member.readOnly).toBe(true);
    expect(isReadOnlySession(member.sessionID)).toBe(true);

    // Wait for spawn prompt/wait microtask to park worker
    await new Promise((r) => setTimeout(r, 10));

    // Worker posts #2, coordinator replies with replyTo: 2 (no explicit @alpha or `to`)
    const workerPost = await postToBoard(storage, "b-wt-fb", {
      author: "alpha",
      message: "Found issue in token.ts",
    });
    const replyPost = await postToBoard(storage, "b-wt-fb", {
      author: "coordinator",
      replyTo: workerPost.seq,
      message: "Please verify expiry check",
    });

    const waitStatus = await checkPeerWait(storage, "b-wt-fb", "alpha", workerPost.seq);
    expect(waitStatus.hasUnreadPeerActivity).toBe(true);
    expect(waitStatus.unreadForWorker.map((p) => p.seq)).toEqual([replyPost.seq]);

    const woken = await control.notifyMentions("b-wt-fb", replyPost);
    expect(woken).toEqual(["alpha"]);

    // Case-insensitive / @-prefixed workerId read cursor normalization
    markSwarmWorkerRead("b-wt-fb", "@Alpha", replyPost.seq + 5);
    expect(getSwarmWorkerMeta(member.sessionID)?.lastSeenSeq).toBe(replyPost.seq + 5);

    // @#channel mention unanswered by a waiting subscriber triggers unanswered_mention stall
    await createChannel(storage, "b-wt-fb", "security", "coordinator", undefined, ["alpha"]);
    await postToBoard(storage, "b-wt-fb", {
      author: "coordinator",
      message: "@#security urgent check needed",
    });
    const stalls = await detectBoardStalls(storage, "b-wt-fb", [
      { name: "alpha", status: "waiting", lastActivityAt: Date.now() },
    ]);
    expect(stalls.some((s) => s.kind === "unanswered_mention" && s.member === "alpha")).toBe(true);

    await control.kill("b-wt-fb", "alpha");
    expect(isReadOnlySession(member.sessionID)).toBe(false);
    await control.killAll();
  });
});
