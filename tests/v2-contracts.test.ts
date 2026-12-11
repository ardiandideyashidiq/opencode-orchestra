import { afterEach, describe, expect, test } from "bun:test";
import {
  archiveChannel,
  checkPeerWait,
  createChannel,
  parseMentions,
  postToBoard,
  readBoardBySeqs,
  type PluginStorage,
} from "../src/board.js";
import { extractConversationContext } from "../src/context.js";
import { completionMessage, createRunRegistry, dispatchBackground } from "../src/dispatch.js";
import plugin from "../src/index.js";
import {
  parseBoostArgs,
  parseTeamworkArgs,
  parseTeamworkClassifierDecision,
} from "../src/parser.js";
import {
  applyContextHook,
  applyIdleParkGuardHook,
  isReadOnlyBlockedTool,
  isReadOnlySession,
  recordExplorationCall,
  recordWorkerTurn,
  registerExplorationBudget,
  registerMaxGeneratorInvocations,
  registerSwarmWorkerSession,
  registerWorkerTurnLimit,
  resetSessionRegistry,
} from "../src/session-registry.js";
import { createSwarmControlPlane } from "../src/swarm-control.js";
import { parseVerificationOutput, verifyReportAutomatically } from "../src/verify.js";

function createMemoryStorage(): PluginStorage {
  const map = new Map<string, unknown>();
  return {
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

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("V2 Contracts", () => {
  afterEach(() => {
    resetSessionRegistry();
  });

  test("board @mention routing does not broadcast targeted mentions to unrelated workers", async () => {
    const storage = createMemoryStorage();
    await postToBoard(storage, "b1", {
      author: "worker-1",
      message: "Hey @worker-2 please check @opencode/plugin types",
    });

    expect(parseMentions("Check @worker-2 and @opencode/plugin")).toEqual(["worker-2"]);

    const w2 = await checkPeerWait(storage, "b1", "worker-2", 0);
    const w3 = await checkPeerWait(storage, "b1", "worker-3", 0);
    expect(w2.hasUnreadPeerActivity).toBe(true);
    expect(w3.hasUnreadPeerActivity).toBe(false);
  });

  test("parseVerificationOutput does not truncate ANSWER on NOTE:/HTTP:/TODO: lines", () => {
    const parsed = parseVerificationOutput(
      [
        "STATUS: PASS",
        "ANSWER: Fixed the endpoint.",
        "NOTE: Cache header is preserved.",
        "HTTP: 200 OK",
        "CLAIMS: endpoint | verified | curl test",
      ].join("\n"),
    );

    expect(parsed.status).toBe("PASS");
    expect(parsed.answer).toContain("Fixed the endpoint.");
    expect(parsed.answer).toContain("NOTE: Cache header is preserved.");
    expect(parsed.answer).toContain("HTTP: 200 OK");
  });

  test("parseTeamworkClassifierDecision does not match 'answer' as 'swe'", () => {
    expect(parseTeamworkClassifierDecision("The answer is review.", "review PR")).toBe("review");
    expect(parseTeamworkClassifierDecision("answer", "audit security")).toBe("audit");
  });

  test("parseBoostArgs does not swallow task words when flag value is invalid", () => {
    const parsed = parseBoostArgs("--rounds fix the bug");
    expect(parsed.rounds).toBeUndefined();
    expect(parsed.task).toBe("--rounds fix the bug");
  });

  test("isReadOnlyBlockedTool blocks capitalized/snake_case mutators and orchestration recursion", () => {
    expect(isReadOnlyBlockedTool("Write")).toBe(true);
    expect(isReadOnlyBlockedTool("write_file")).toBe(true);
    expect(isReadOnlyBlockedTool("Bash")).toBe(true);
    expect(isReadOnlyBlockedTool("boost")).toBe(true);
    expect(isReadOnlyBlockedTool("teamwork")).toBe(true);
    expect(isReadOnlyBlockedTool("swarm")).toBe(true);
    expect(isReadOnlyBlockedTool("swarm_spawn")).toBe(true);
    expect(isReadOnlyBlockedTool("read_file")).toBe(false);
  });

  test("completionMessage omits worker report on blocked and surfaces verified answer on verified", () => {
    const blocked = completionMessage("boost", "boost-1", "task", {
      status: "blocked",
      detail: "missing credentials",
    });
    expect(blocked).not.toContain("<untrusted_worker_report>");
    expect(blocked).toContain("missing credentials");

    const verified = completionMessage("boost", "boost-2", "task", {
      status: "verified",
      answer: "42 is the verified answer.",
    });
    expect(verified).toContain("Verified answer:");
    expect(verified).toContain("42 is the verified answer.");
  });

  test("RunRegistry + dispatchBackground cancels live run without delivering completion", async () => {
    const reg = createRunRegistry();
    const synthetics: string[] = [];
    const runStarted = deferred<void>();
    let observedAbort = false;

    const runID = dispatchBackground({
      session: {
        async synthetic(input) {
          synthetics.push(input.text);
        },
      },
      sessionID: "s-cancel",
      role: "boost",
      task: "long task",
      registry: reg,
      run: async ({ signal, onProgress }) => {
        onProgress("working");
        runStarted.resolve();
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => {
            observedAbort = true;
            reject(new Error("aborted"));
          });
        });
        return "unreachable";
      },
      verify: async () => ({ status: "verified", answer: "done" }),
    });

    await runStarted.promise;
    expect(reg.get(runID)?.progress).toBe("working");
    expect(reg.cancel(runID)).toBe(true);
    await Promise.resolve();
    expect(observedAbort).toBe(true);
    expect(reg.get(runID)?.status).toBe("cancelled");
    expect(synthetics).toHaveLength(0);
  });

  test("SwarmControlPlane spawns, rejects duplicates, wakes waiting worker on @mention, and kills cleanly", async () => {
    const storage = createMemoryStorage();
    const synthetics: Array<{ sessionID: string; text: string; resume?: boolean }> = [];
    const interrupted: string[] = [];
    let counter = 0;

    const initialParked = deferred<void>();
    const mentionHandled = deferred<void>();
    let waitCalls = 0;

    const control = createSwarmControlPlane(
      {
        async create() {
          return { id: `child-${++counter}` };
        },
        async prompt() {},
        async wait() {
          waitCalls++;
          if (waitCalls === 1) {
            queueMicrotask(() => initialParked.resolve());
          }
        },
        async interrupt({ sessionID }) {
          interrupted.push(sessionID);
        },
        async context() {
          return [];
        },
        async generate() {
          return { text: "" };
        },
        async synthetic(input) {
          synthetics.push(input);
          mentionHandled.resolve();
        },
      },
      storage,
    );

    const member = await control.spawn({
      parentSessionID: "parent-1",
      boardId: "b-reactive",
      name: "backend",
      brief: "Audit auth",
    });

    await expect(
      control.spawn({
        parentSessionID: "parent-1",
        boardId: "b-reactive",
        name: "backend",
        brief: "Duplicate",
      }),
    ).rejects.toThrow(/already exists/i);

    await initialParked.promise;
    await Promise.resolve();
    expect((await control.status("b-reactive")).members[0]?.status).toBe("waiting");

    const post = await postToBoard(storage, "b-reactive", {
      author: "frontend",
      message: "@backend can you check token expiry?",
    });
    const woken = await control.notifyMentions("b-reactive", post);
    expect(woken).toEqual(["backend"]);
    await mentionHandled.promise;

    expect(synthetics).toHaveLength(1);
    expect(synthetics[0].sessionID).toBe(member.sessionID);
    expect(synthetics[0].resume).toBe(true);
    expect(synthetics[0].text).toContain("token expiry");

    expect(await control.kill("b-reactive", "backend")).toBe(true);
    expect(interrupted).toContain(member.sessionID);
    expect((await control.status("b-reactive")).members[0]?.status).toBe("killed");
    await control.killAll();
  });

  test("applyIdleParkGuardHook prevents concurrent duplicate wakeups and preserves lastSeenSeq on synthetic failure", async () => {
    const storage = createMemoryStorage();
    registerSwarmWorkerSession("sess-w2", "b-idle", "worker-2", 0);
    await postToBoard(storage, "b-idle", {
      author: "worker-1",
      to: "worker-2",
      message: "Check race condition",
    });

    // 1. Failed synthetic must NOT advance lastSeenSeq
    const failed = await applyIdleParkGuardHook(
      { sessionID: "sess-w2" },
      storage,
      {
        async synthetic() {
          throw new Error("transient synthetic failure");
        },
      },
    );
    expect(failed).toBe(false);

    // 2. Concurrent overlapping idle calls must only fire synthetic ONCE
    let syntheticCalls = 0;
    const gate = deferred<void>();
    const dispatcher = {
      async synthetic() {
        syntheticCalls++;
        await gate.promise;
      },
    };
    const p1 = applyIdleParkGuardHook({ sessionID: "sess-w2" }, storage, dispatcher);
    const p2 = applyIdleParkGuardHook({ sessionID: "sess-w2" }, storage, dispatcher);
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1, r2].filter(Boolean)).toHaveLength(1);
    expect(syntheticCalls).toBe(1);
  });

  test("verifyReportAutomatically enforces read-only on non-coder modes and supports multi-round recheck + abort", async () => {
    let toolsSeenInInvestigate: Record<string, unknown> = {};
    let sawReadOnlyDuringPrompt = false;
    let round = 0;
    const fakeClient: any = {
      async create() {
        return { id: `v-${++round}` };
      },
      async prompt({ sessionID }: { sessionID: string }) {
        sawReadOnlyDuringPrompt = isReadOnlySession(sessionID);
        const evt = {
          sessionID,
          system: [],
          tools: { read_file: {}, write_file: {}, Bash: {}, boost: {} },
        };
        await applyContextHook(evt);
        toolsSeenInInvestigate = evt.tools;
      },
      async wait() {},
      async context() {
        const text =
          round === 1
            ? "Inconclusive first pass"
            : "STATUS: PASS\nANSWER: Verified on round 2";
        return [{ type: "assistant", content: [{ type: "text", text }] }];
      },
      async generate() {
        return { text: "" };
      },
    };

    const res = await verifyReportAutomatically(fakeClient, {
      sessionID: "parent-v",
      task: "Check docs",
      report: "Draft report",
      mode: "investigate",
      maxVerificationRounds: 2,
    });
    expect(res.blocked).toBe(false);
    expect(res.answer).toBe("Verified on round 2");
    expect(res.verifierSessionIDs).toEqual(["v-1", "v-2"]);
    expect(Object.keys(toolsSeenInInvestigate)).toEqual(["read_file"]);
    expect(sawReadOnlyDuringPrompt).toBe(true);
    // Registration must not leak after verification finishes.
    expect(isReadOnlySession("v-2")).toBe(false);

    // AbortSignal stops verification before creating a child session
    const controller = new AbortController();
    controller.abort();
    await expect(
      verifyReportAutomatically(fakeClient, {
        sessionID: "parent-v",
        task: "Check docs",
        report: "Draft",
        mode: "investigate",
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/i);
  });

  test("direct /boost slash command runs end-to-end and delivers Verified answer via synthetic", async () => {
    const storage = createMemoryStorage();
    const commands = new Map<string, { execute: (input: any) => Promise<void> }>();
    const synthetics: Array<{ sessionID: string; text: string; resume: boolean }> = [];
    const finalDelivered = deferred<void>();
    let childCounter = 0;

    const fakeCtx: any = {
      options: { improvementRounds: 0 },
      location: { directory: "/tmp/proj" },
      storage,
      session: {
        async get() {
          return { model: { providerID: "test", id: "m1" } };
        },
        async create() {
          return { id: `c-${++childCounter}` };
        },
        async prompt() {},
        async wait() {},
        async context({ sessionID }: { sessionID: string }) {
          // Last child is Boost Final Verifier
          const text =
            sessionID === "c-1"
              ? "L0 investigation findings"
              : sessionID === "c-2"
                ? "VERDICT: PASS\nAll verified."
                : "STATUS: PASS\nANSWER: Root cause is stale cache.";
          return [{ type: "assistant", content: [{ type: "text", text }] }];
        },
        async generate() {
          return { text: "investigate" };
        },
        async synthetic(input: { sessionID: string; text: string; resume: boolean }) {
          synthetics.push(input);
          if (input.resume) finalDelivered.resolve();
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
          return { dispose: async () => { commands.clear(); } };
        },
      },
      tool: {
        async transform() {
          return { dispose: async () => {} };
        },
      },
    };

    const cleanup = await plugin.setup(fakeCtx);
    try {
      await commands.get("boost")!.execute({
        sessionID: "parent-e2e",
        prompt: { text: "--investigate Why is cache stale?" },
        delivery: "steer",
      });
      await finalDelivered.promise;

      expect(synthetics[0].resume).toBe(false);
      expect(synthetics[0].text).toContain("Dispatched boost-");
      const finalMsg = synthetics.find((s) => s.resume === true);
      expect(finalMsg?.text).toContain("Verified answer:");
      expect(finalMsg?.text).toContain("L0 investigation findings");
    } finally {
      await cleanup?.();
    }
  });

  test("extractConversationContext scans past tool-heavy messages without starving", async () => {
    const messages = [
      { type: "user", content: [{ type: "text", text: "Earlier requirement: keep API backward-compatible" }] },
      ...Array.from({ length: 20 }, () => ({ type: "tool", content: [{ type: "tool_result", text: "" }] })),
      { type: "user", content: [{ type: "text", text: "/boost refactor auth" }] },
    ];
    const ctx = await extractConversationContext(
      { async context() { return messages as any; } },
      "s1",
    );
    expect(ctx).toContain("keep API backward-compatible");
  });

  test("plugin registers built-in skills and compaction hook preserves swarm identity", async () => {
    const storage = createMemoryStorage();
    const registeredSkills: string[] = [];
    const hooks = new Map<string, (event: any) => Promise<void>>();

    const fakeCtx: any = {
      options: {},
      location: { directory: "/tmp/proj" },
      storage,
      skill: {
        async transform(cb: (editor: any) => void) {
          cb({
            add(skill: { name: string }) {
              registeredSkills.push(skill.name);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        async hook(name: string, fn: (event: any) => Promise<void>) {
          hooks.set(name, fn);
          return { dispose: async () => { hooks.delete(name); } };
        },
        async prompt() {},
        async synthetic() {},
      },
      command: { async transform() { return { dispose: async () => {} }; } },
      tool: { async transform() { return { dispose: async () => {} }; } },
    };

    const cleanup = await plugin.setup(fakeCtx);
    try {
      expect(registeredSkills).toEqual([
        "orchestra-dispatch",
        "orchestra-swarm-protocol",
        "orchestra-verification-discipline",
        "orchestra-swarm-monitor",
        "orchestra-swarm-narrator",
      ]);
      expect(hooks.has("compaction")).toBe(true);
      expect(hooks.has("retry")).toBe(true);

      registerSwarmWorkerSession("worker-sess-1", "b-compact", "worker-1", 3);
      const evt = { sessionID: "worker-sess-1", system: [] as Array<{ type: string; text: string }> };
      await hooks.get("compaction")!(evt);
      expect(evt.system[0]?.text).toContain('boardId="b-compact"');
      expect(evt.system[0]?.text).toContain('workerId="worker-1"');
    } finally {
      await cleanup?.();
    }
  });

  test("2.2.0: readBoardBySeqs, turn-limit guard, and swe_light / document_review flags", async () => {
    const storage = createMemoryStorage();
    await postToBoard(storage, "b-seqs", { author: "a", message: "one" });
    await postToBoard(storage, "b-seqs", { author: "b", message: "two" });
    await postToBoard(storage, "b-seqs", { author: "c", message: "three" });
    const picked = await readBoardBySeqs(storage, "b-seqs", [1, 3]);
    expect(picked.map((p) => p.seq)).toEqual([1, 3]);

    registerWorkerTurnLimit("bounded-1", 2);
    expect(recordWorkerTurn("bounded-1")?.exceeded).toBe(false);
    expect(recordWorkerTurn("bounded-1")?.exceeded).toBe(false);
    expect(recordWorkerTurn("bounded-1")?.exceeded).toBe(true);

    expect(parseTeamworkArgs("--swe-light Fix typo").mode).toBe("swe_light");
    expect(parseTeamworkArgs("--doc-review Audit RFC").mode).toBe("document_review");
  });

  test("2.3.0: SwarmControlPlane supports board title and per-worker worktree isolation", async () => {
    const storage = createMemoryStorage();
    const createdLocations: Array<string | undefined> = [];
    const control = createSwarmControlPlane(
      {
        async get() {
          return { projectID: "proj-1", model: { providerID: "p", id: "m" } };
        },
        async create(input) {
          createdLocations.push(input.location?.directory);
          return { id: "wt-child-1" };
        },
        async prompt() {},
        async wait() {},
        async context() {
          return [];
        },
        async generate() {
          return { text: "" };
        },
        async synthetic() {},
      },
      storage,
      {
        async create({ name }) {
          return { directory: `/tmp/wt/${name}` };
        },
        async remove() {},
      },
    );

    control.setTitle("b-wt", "Auth Refactor Swarm");
    const member = await control.spawn({
      parentSessionID: "p1",
      boardId: "b-wt",
      name: "auth",
      brief: "Refactor JWT",
      useWorktree: true,
    });
    expect(member.worktreeDirectory).toBe("/tmp/wt/b-wt-auth");
    expect(createdLocations).toEqual(["/tmp/wt/b-wt-auth"]);
    expect((await control.status("b-wt")).title).toBe("Auth Refactor Swarm");
    await control.killAll();
  });

  test("2.4.0: channel lifecycle, archived rejection, exploration budget & max generator invocations", async () => {
    const storage = createMemoryStorage();
    await createChannel(storage, "b-ch", "blockers", "coordinator", "Blocking issues");
    await archiveChannel(storage, "b-ch", "blockers");
    await expect(
      postToBoard(storage, "b-ch", { author: "worker-1", channel: "blockers", message: "late post" }),
    ).rejects.toThrow(/archived/i);

    registerExplorationBudget("exp-1", 2);
    expect(recordExplorationCall("exp-1")?.exceeded).toBe(false);
    expect(recordExplorationCall("exp-1")?.exceeded).toBe(false);
    expect(recordExplorationCall("exp-1")?.exceeded).toBe(true);

    registerMaxGeneratorInvocations("gen-1", 2);
    const evt1 = { sessionID: "gen-1", system: [] as Array<{ type: string; text?: string }>, tools: { read_file: {}, write_file: {} } };
    await applyContextHook(evt1);
    expect(Object.keys(evt1.tools)).toEqual(["read_file", "write_file"]);
    const evt2 = { sessionID: "gen-1", system: [] as Array<{ type: string; text?: string }>, tools: { read_file: {}, write_file: {} } };
    await applyContextHook(evt2);
    expect(Object.keys(evt2.tools)).toEqual(["read_file"]);
    expect(evt2.system[0]?.text).toContain("Max-Turns Guard");
  });
});
