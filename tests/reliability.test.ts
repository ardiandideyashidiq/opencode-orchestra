import { afterEach, describe, expect, test } from "bun:test";
import { postToBoard, readBoard, type PluginStorage } from "../src/board.js";
import plugin from "../src/index.js";
import { runIsolatedWorker, type BoostSessionClient } from "../src/pipeline.js";
import {
  isCoordinatorSession,
  registerCoordinatorSession,
  registerReadOnlySession,
  isReadOnlySession,
  resetSessionRegistry,
} from "../src/session-registry.js";
import { runSwarmPipeline } from "../src/swarm.js";
import { runTeamworkPipeline } from "../src/teamwork.js";

function createMemoryStorage(): PluginStorage {
  const map = new Map<string, unknown>();
  return {
    // Clone on the way in and out so tests cannot pass by mutating a
    // returned reference without an explicit set() — matching a real
    // serializing storage host.
    async get(key) {
      const value = map.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    async set(key, value) {
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

afterEach(() => {
  resetSessionRegistry();
});

describe("Shared Board Contract (src/board.ts)", () => {
  test("assigns monotonic seq numbers and filters readBoard strictly by afterSeq", async () => {
    const storage = createMemoryStorage();
    const p1 = await postToBoard(storage, "b1", {
      author: "coordinator",
      to: "all",
      message: "Start",
    });
    const p2 = await postToBoard(storage, "b1", {
      author: "worker-1",
      message: "Found auth bug",
    });
    const p3 = await postToBoard(storage, "b1", {
      author: "worker-2",
      to: "worker-1",
      message: "Confirmed in middleware",
    });

    expect([p1.seq, p2.seq, p3.seq]).toEqual([1, 2, 3]);
    expect(await readBoard(storage, "b1", 0)).toHaveLength(3);
    const delta = await readBoard(storage, "b1", 1);
    expect(delta.map((p) => p.seq)).toEqual([2, 3]);
    expect(delta[1].to).toBe("worker-1");
    expect(await readBoard(storage, "b1", 3)).toEqual([]);
  });

  test("returns empty array when storage contains missing or non-array data", async () => {
    const storage = createMemoryStorage();
    expect(await readBoard(storage, "missing")).toEqual([]);
    await storage.set("swarm:board:corrupt", { invalid: true });
    expect(await readBoard(storage, "corrupt")).toEqual([]);
  });

  test("serializes concurrent postToBoard calls without dropping posts or duplicating seq", async () => {
    const map = new Map<string, unknown>();
    const asyncStorage: PluginStorage = {
      async get(key) {
        await Promise.resolve();
        return map.get(key);
      },
      async set(key, value) {
        await Promise.resolve();
        map.set(key, value);
      },
      async remove(key) {
        map.delete(key);
      },
    };

    const posts = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        postToBoard(asyncStorage, "b-concurrent", {
          author: `worker-${idx + 1}`,
          message: `finding ${idx + 1}`,
        }),
      ),
    );

    const seqs = posts.map((p) => p.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    const stored = await readBoard(asyncStorage, "b-concurrent", 0);
    expect(stored).toHaveLength(5);
    expect(stored.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("Swarm Worktree & Board Reliability (src/swarm.ts)", () => {
  test("falls back to shared workspace when worktree.create throws", async () => {
    const createInputs: Array<{ parentID?: string; location?: { directory: string } }> = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-1" };
      },
      async create(input) {
        counter++;
        createInputs.push({ parentID: input.parentID, location: input.location });
        return { id: `fb-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "Worker ok" }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-fb",
      task: "Audit files",
      mode: "fanout",
      workers: 2,
      useWorktree: true,
      worktree: {
        async create() {
          throw new Error("git worktree unsupported");
        },
        async remove() {
          throw new Error("should not be called when 0 worktrees created");
        },
      },
    });

    expect(res.worktreesUsed).toBe(0);
    expect(res.succeededWorkers).toBe(2);
    expect(createInputs[0].parentID).toBe("parent-fb");
    expect(createInputs[0].location).toBeUndefined();
  });

  test("cleans up created worktrees even when all workers fail", async () => {
    const removed: string[] = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-1" };
      },
      async create() {
        counter++;
        return { id: `fail-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        throw new Error(`${input.sessionID} failed`);
      },
      async context() {
        return [];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-clean",
        task: "Audit files",
        mode: "fanout",
        workers: 2,
        useWorktree: true,
        worktree: {
          async create(input) {
            return { directory: `/tmp/wt/${input.name}` };
          },
          async remove(input) {
            removed.push(input.directory);
          },
        },
      }),
    ).rejects.toThrow("All 2 Swarm Workers failed");

    expect(removed).toHaveLength(2);
  });

  test("passes peer board posts into Synthesizer <shared_board_log>", async () => {
    const storage = createMemoryStorage();
    const prompts: string[] = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `bd-${counter}` };
      },
      async prompt(input) {
        prompts.push(input.text);
        // Simulate worker-1 posting to the shared board during execution
        if (input.sessionID === "bd-1") {
          const match = /boardId="([^"]+)"/.exec(input.text);
          if (match) {
            await postToBoard(storage, match[1], {
              author: "worker-1",
              to: "all",
              message: "Cache key collision in session.ts:42",
            });
          }
        }
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "Done" }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-bd",
      task: "Inspect cache",
      mode: "fanout",
      workers: 2,
      storage,
    });

    expect(res.boardPostsCount).toBe(2);
    const synthPrompt = prompts[prompts.length - 1];
    expect(synthPrompt).toContain("<shared_board_log>");
    expect(synthPrompt).toContain("Cache key collision in session.ts:42");
  });
});

describe("Teamwork Storage Fault Tolerance (src/teamwork.ts)", () => {
  test("completes pipeline even when storage.set throws", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `tw-err-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "tw-err-2" || input.sessionID === "tw-err-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nOk" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Implemented" }] }];
      },
      async generate() {
        return { text: "swe" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-tw-err",
      task: "Add validation",
      mode: "swe",
      storage: {
        async get() {
          return undefined;
        },
        async set() {
          throw new Error("disk full");
        },
        async remove() {},
      },
    });

    expect(res.gateVerdict).toBe("PASS");
    expect(res.report).toBe("Implemented");
  });
});

describe("Plugin Wiring Contract (src/index.ts)", () => {
  test("registers commands, tools, scoping interview prompt, worktree flag, and board tools", async () => {
    const commands = new Map<string, { execute: (input: any) => Promise<void> }>();
    const tools = new Map<string, { execute: (input: any, ctx: any) => Promise<any> }>();
    const prompted: Array<{ sessionID: string; text: string }> = [];
    const synthetics: Array<{ sessionID: string; text: string; resume: boolean }> = [];
    let commandReloaded = false;
    let toolReloaded = false;
    const storage = createMemoryStorage();

    const fakeCtx: any = {
      options: {},
      location: { directory: "/tmp/proj" },
      storage,
      worktree: {
        async create() {
          return { directory: "/tmp/wt" };
        },
        async remove() {},
      },
      session: {
        async prompt(input: { sessionID: string; text: string }) {
          prompted.push({ sessionID: input.sessionID, text: input.text });
          return {};
        },
        async synthetic(input: { sessionID: string; text: string; resume: boolean }) {
          synthetics.push(input);
          return {};
        },
      },
      command: {
        async transform(cb: (editor: any) => void) {
          cb({
            add(def: { name: string; execute: (input: any) => Promise<void> }) {
              commands.set(def.name, def);
            },
          });
          // Faithful dispose: a real host stops routing to unregistered
          // commands/tools after cleanup.
          return { dispose: async () => { commands.clear(); } };
        },
        async reload() {
          commandReloaded = true;
        },
      },
      tool: {
        async transform(cb: (editor: any) => void) {
          cb({
            add(def: { name: string; execute: (input: any, ctx: any) => Promise<any> }) {
              tools.set(def.name, def);
            },
          });
          return { dispose: async () => { tools.clear(); } };
        },
        async reload() {
          toolReloaded = true;
        },
      },
    };

    const cleanup = await plugin.setup(fakeCtx);
    try {

    expect([...commands.keys()].sort()).toEqual(["boost", "swarm", "teamwork"]);
    expect([...tools.keys()].sort()).toEqual([
      "boost",
      "orchestra_cancel",
      "orchestra_status",
      "swarm",
      "swarm_board_head",
      "swarm_board_post",
      "swarm_board_read",
      "swarm_board_status",
      "swarm_channel",
      "swarm_kill",
      "swarm_model",
      "swarm_spawn",
      "swarm_status",
      "swarm_task",
      "swarm_title",
      "swarm_wait_check",
      "teamwork",
    ]);

    // /teamwork with interview uses prompt; --no-interview dispatches directly via synthetic
    await commands.get("teamwork")!.execute({
      sessionID: "s1",
      prompt: { text: "Build auth" },
      delivery: "steer",
    });
    await commands.get("teamwork")!.execute({
      sessionID: "s1",
      prompt: { text: "--no-interview Build auth" },
      delivery: "steer",
    });
    expect(prompted[0].text).toBe("Build auth");
    expect(synthetics[0].resume).toBe(false);
    expect(synthetics[0].text).toContain("Dispatched teamwork-");

    // /swarm --worktree dispatches directly via synthetic. A distinct
    // session is used because slash commands now respect the pending-run
    // guard (`hasPendingRun`): the teamwork run above is still in flight
    // on "s1", so a second direct dispatch on the same session is held.
    await commands.get("swarm")!.execute({
      sessionID: "s1-swarm",
      prompt: { text: "--worktree Audit src" },
      delivery: "steer",
    });
    expect(synthetics[1].resume).toBe(false);
    expect(synthetics[1].text).toContain("Dispatched swarm-");

    // /boost with task dispatches directly via synthetic (no 2-hop prompt)
    const original = "Why is charging wrong?\ncat /sys/devices/platform/charger/bypass_charger\n0";
    await commands.get("boost")!.execute({
      sessionID: "battery",
      prompt: { text: original },
      delivery: "steer",
    });
    expect(synthetics[2].sessionID).toBe("battery");
    expect(synthetics[2].resume).toBe(false);
    expect(synthetics[2].text).toContain("Dispatched boost-");
    expect(prompted).toHaveLength(1);

    // swarm_board_post + swarm_board_read round-trip
    const postRes = await tools.get("swarm_board_post")!.execute(
      { boardId: "b-test", author: "worker-1", to: "all", message: "Hello peers" },
      {},
    );
    expect(postRes.content).toContain("Posted #1 to board b-test.");

    const readAll = await tools.get("swarm_board_read")!.execute(
      { boardId: "b-test" },
      {},
    );
    expect(readAll.content).toBe("#1 [@worker-1 -> @all]: Hello peers");

    const readDelta = await tools.get("swarm_board_read")!.execute(
      { boardId: "b-test", afterSeq: 1 },
      {},
    );
    expect(readDelta.content).toBe("(no new posts on board)");

    // Empty-task command usage prompts (asserted BEFORE cleanup, while the
    // commands are still registered; a distinct session avoids the
    // pending-run guard for the teamwork run dispatched above on "s1").
    const prevCount = prompted.length;
    await commands.get("boost")!.execute({
      sessionID: "empty-1",
      prompt: { text: "   " },
      delivery: "steer",
    });
    await commands.get("teamwork")!.execute({
      sessionID: "empty-1",
      prompt: { text: "" },
      delivery: "steer",
    });
    await commands.get("swarm")!.execute({
      sessionID: "empty-1",
      prompt: { text: "" },
      delivery: "steer",
    });
    expect(prompted[prevCount].text).toBe("   ");
    expect(prompted[prevCount + 1].text).toBe("/teamwork");
    expect(prompted[prevCount + 2].text).toBe("/swarm");
    } finally {
      await cleanup?.();
    }

    // Cleanup must actually unregister commands/tools on the host.
    expect(commands.size).toBe(0);
    expect(tools.size).toBe(0);
  });

  test("runIsolatedWorker suppresses unhandled rejection when wait() rejects after abort", async () => {
    let rejectWait!: (err: Error) => void;
    let resolveWaitStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      resolveWaitStarted = resolve;
    });
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const fakeClient: BoostSessionClient = {
        async create() {
          return { id: "abort-sess" };
        },
        async prompt() {
          return {};
        },
        wait() {
          resolveWaitStarted();
          return new Promise<void>((_, reject) => {
            rejectWait = reject;
          });
        },
        async context() {
          return [];
        },
        async interrupt() {
          // Simulate session wait rejecting asynchronously after interrupt
          queueMicrotask(() => rejectWait(new Error("session interrupted")));
        },
        async generate() {
          return { text: "" };
        },
      };

      const runPromise = runIsolatedWorker(
        fakeClient,
        "parent-abort",
        "Abort Test Worker",
        "Do work",
        undefined,
        controller.signal,
      );

      await waitStarted;
      controller.abort();

      await expect(runPromise).rejects.toThrow("Abort Test Worker aborted.");
      // Drain one macrotask turn so the runtime has had its chance to
      // surface any unhandled rejection (not a sleep-for-behavior: the
      // behavior under test has already settled above).
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("plugin.setup returns a Cleanup handler that disposes registrations and resets session registry", async () => {
    const disposed: string[] = [];
    const fakeCtx: any = {
      options: {},
      location: { directory: "/tmp/proj" },
      storage: createMemoryStorage(),
      session: {
        async prompt() {
          return {};
        },
        async hook(name: string) {
          return {
            dispose: async () => {
              disposed.push(`hook:${name}`);
            },
          };
        },
      },
      command: {
        async transform() {
          return {
            dispose: async () => {
              disposed.push("command");
            },
          };
        },
        async reload() {},
      },
      tool: {
        async transform() {
          return {
            dispose: async () => {
              disposed.push("tool");
            },
          };
        },
        async reload() {},
      },
    };

    const cleanup = await plugin.setup(fakeCtx);
    expect(typeof cleanup).toBe("function");

    registerCoordinatorSession("cleanup-coord", "boost");
    registerReadOnlySession("cleanup-ro");
    expect(isCoordinatorSession("cleanup-coord")).toBe(true);
    expect(isReadOnlySession("cleanup-ro")).toBe(true);

    await cleanup!();

    expect(disposed.sort()).toEqual([
      "command",
      "hook:compaction",
      "hook:context",
      "hook:experimental.idle",
      "hook:retry",
      "tool",
    ]);
    expect(isCoordinatorSession("cleanup-coord")).toBe(false);
    expect(isReadOnlySession("cleanup-ro")).toBe(false);
  });
});
