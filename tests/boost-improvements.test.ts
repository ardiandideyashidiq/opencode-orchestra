import { afterEach, describe, expect, test } from "bun:test";
import type { BoostRunState, PluginStorage } from "../src/board.js";
import { hasReportUnresolvedGaps } from "../src/context.js";
import { createRunRegistry } from "../src/dispatch.js";
import plugin from "../src/index.js";
import {
  heuristicClassifyBoostRouting,
  parseBoostArgs,
  parseVerificationDecision,
} from "../src/parser.js";
import { runBoostPipeline, type BoostSessionClient } from "../src/pipeline.js";
import {
  recordExplorationCall,
  recordWorkerTurn,
  resetSessionRegistry,
} from "../src/session-registry.js";
import { parseVerificationOutput } from "../src/verify.js";

function createMemoryStorage(): PluginStorage & { dump(): Map<string, unknown> } {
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
    dump() {
      return map;
    },
  };
}

afterEach(() => {
  resetSessionRegistry();
});

describe("Boost arg parsing & routing heuristics", () => {
  test("parses --solo, --delegate, --worktree, and --no-verify flags", () => {
    const solo = parseBoostArgs("--solo --no-verify Explain clampTimeoutMs");
    expect(solo.routing).toBe("solo");
    expect(solo.skipVerification).toBe(true);
    expect(solo.useWorktree).toBe(false);
    expect(solo.task).toBe("Explain clampTimeoutMs");

    const del = parseBoostArgs("--deep -w --coder Fix race condition");
    expect(del.routing).toBe("delegate");
    expect(del.useWorktree).toBe(true);
    expect(del.mode).toBe("coder");
    expect(del.task).toBe("Fix race condition");
  });

  test("heuristicClassifyBoostRouting routes simple tasks to solo and complex tasks to delegate", () => {
    expect(heuristicClassifyBoostRouting("Explain what clampTimeoutMs returns")).toBe("solo");
    expect(heuristicClassifyBoostRouting("Fix typo in README.md")).toBe("solo");
    expect(heuristicClassifyBoostRouting("Fix deadlock in connection pool")).toBe("delegate");
    expect(heuristicClassifyBoostRouting("Refactor auth middleware across all routes")).toBe("delegate");
    expect(heuristicClassifyBoostRouting("Line 1\nLine 2\nLine 3")).toBe("delegate");
  });
});

describe("Boost Solo vs Delegation & skipVerification", () => {
  test("auto-routes simple task to solo (1 child session, skips Phase 2b & Phase 3)", async () => {
    let counter = 0;
    let turnLimitDuringL0 = false;
    let explorationLimitDuringL0 = false;

    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `solo-${counter}` };
      },
      async prompt(input) {
        // Solo mode tightens worker limits (<= 20 turns, <= 15 exploration calls)
        for (let i = 0; i <= 20; i++) {
          const t = recordWorkerTurn(input.sessionID);
          if (t?.exceeded) turnLimitDuringL0 = true;
        }
        for (let i = 0; i < 16; i++) {
          const e = recordExplorationCall(input.sessionID);
          if (e?.exceeded) explorationLimitDuringL0 = true;
        }
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "clampTimeoutMs bounds timeout to [1000, 3600000]." }] }];
      },
      async generate() {
        return { text: "investigate" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-solo",
      task: "Explain what clampTimeoutMs returns",
    });

    expect(res.routing).toBe("solo");
    expect(res.roundsExecuted).toBe(0);
    expect(res.childSessionIDs).toEqual(["solo-1"]);
    expect(res.verificationVerdict).toBe("PASS");
    expect(turnLimitDuringL0).toBe(true);
    expect(explorationLimitDuringL0).toBe(true);
  });

  test("solo task escalates to Phase 3 verification when L0 report has unresolved gaps", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `esc-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "esc-1") {
          return [
            {
              type: "assistant",
              content: [{ type: "text", text: "## Remaining Questions & Gaps\n- Could not verify edge case X" }],
            },
          ];
        }
        if (input.sessionID === "esc-2") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: FAIL\nEdge case X still open" }] }];
        }
        if (input.sessionID === "esc-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Verified edge case X.\n## Remaining Questions & Gaps\nNone" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nComplete." }] }];
      },
      async generate() {
        return { text: "investigate" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-esc",
      task: "Explain cache TTL",
      routing: "solo",
      maxExtraVerificationRounds: 1,
    });

    expect(res.routing).toBe("solo");
    expect(res.verificationVerdict).toBe("PASS");
    expect(res.childSessionIDs).toEqual(["esc-1", "esc-2", "esc-3", "esc-4"]);
  });

  test("skipVerification skips Phase 3 and returns SKIPPED", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `skip-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "Implemented fix." }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-skip",
      task: "Fix deadlock in pool",
      routing: "delegate",
      improvementRounds: 1,
      skipVerification: true,
    });

    expect(res.verificationVerdict).toBe("SKIPPED");
    expect(res.childSessionIDs).toEqual(["skip-1", "skip-2"]);
  });
});

describe("Boost Worktree Isolation, Rollback & Milestone Persistence", () => {
  test("creates worktree for coder runs, passes location without parentID, and preserves on success", async () => {
    const storage = createMemoryStorage();
    const createInputs: Array<{ parentID?: string; location?: { directory: string } }> = [];
    const removed: string[] = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-boost" };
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
        return [{ type: "assistant", content: [{ type: "text", text: "Done" }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-wt",
      task: "Fix typo in docs",
      mode: "coder",
      routing: "solo",
      useWorktree: true,
      storage,
      worktree: {
        async create(input) {
          return { directory: `/tmp/wt/${input.name}` };
        },
        async remove(input) {
          removed.push(input.directory);
        },
      },
    });

    expect(res.worktreeDirectory).toMatch(/^\/tmp\/wt\/boost-/);
    expect(removed).toHaveLength(0);
    expect(createInputs[0].parentID).toBeUndefined();
    expect(createInputs[0].location).toEqual({ directory: res.worktreeDirectory! });

    const boostEntries = Array.from(storage.dump().entries()).filter(([k]) =>
      k.startsWith("boost:run:"),
    );
    expect(boostEntries).toHaveLength(1);
    const saved = boostEntries[0][1] as BoostRunState;
    expect(saved.status).toBe("completed");
    expect(saved.worktreeDirectory).toBe(res.worktreeDirectory);
  });

  test("rolls back worktree with force=true when worker fails or aborts", async () => {
    const storage = createMemoryStorage();
    const removed: Array<{ directory: string; force: boolean }> = [];

    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-rb" };
      },
      async create() {
        return { id: "wt-fail-1" };
      },
      async prompt() {
        return {};
      },
      async wait() {
        throw new Error("worker crashed mid-edit");
      },
      async context() {
        return [];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    await expect(
      runBoostPipeline(fakeClient, {
        sessionID: "parent-rb",
        task: "Implement feature",
        mode: "coder",
        routing: "solo",
        useWorktree: true,
        storage,
        worktree: {
          async create(input) {
            return { directory: `/tmp/wt/${input.name}` };
          },
          async remove(input) {
            removed.push({ directory: input.directory, force: input.force });
          },
        },
      }),
    ).rejects.toThrow("worker crashed mid-edit");

    expect(removed).toHaveLength(1);
    expect(removed[0].force).toBe(true);
    const boostEntries = Array.from(storage.dump().entries()).filter(([k]) =>
      k.startsWith("boost:run:"),
    );
    expect((boostEntries[0][1] as BoostRunState).status).toBe("failed");
  });

  test("falls back to shared workspace when worktree.create fails", async () => {
    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-fb" };
      },
      async create() {
        return { id: "fb-1" };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "Done" }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-fb",
      task: "Fix typo",
      mode: "coder",
      routing: "solo",
      useWorktree: true,
      worktree: {
        async create() {
          throw new Error("git worktree failed");
        },
        async remove() {
          throw new Error("should not be called");
        },
      },
    });

    expect(res.worktreeFallback).toBe(true);
    expect(res.worktreeDirectory).toBeUndefined();
  });
});

describe("RunRegistry Storage Persistence & Hydration", () => {
  test("persists runs across registry instances and marks stale running runs as failed on hydrate", async () => {
    const storage = createMemoryStorage();
    const reg1 = createRunRegistry(100, { storage });
    reg1.register({
      runID: "boost-1",
      role: "boost",
      sessionID: "s1",
      task: "Fix bug",
      status: "running",
      progress: "Running L0",
      startedAt: 1000,
      updatedAt: 1000,
      controller: new AbortController(),
    });
    reg1.register({
      runID: "boost-2",
      role: "boost",
      sessionID: "s1",
      task: "Explain API",
      status: "completed",
      progress: "Finished (verified)",
      startedAt: 2000,
      updatedAt: 2500,
      controller: new AbortController(),
    });
    // Allow async locked write to settle
    await new Promise((r) => setTimeout(r, 10));

    const reg2 = createRunRegistry(100, { storage });
    await reg2.hydrate();
    const r1 = reg2.get("boost-1");
    const r2 = reg2.get("boost-2");
    expect(r1?.status).toBe("failed");
    expect(r1?.progress).toContain("Interrupted by plugin restart");
    expect(r2?.status).toBe("completed");
    expect(reg2.cancel("boost-1")).toBe(false);
  });

  test("plugin.setup hydrates runRegistry from ctx.storage", async () => {
    const storage = createMemoryStorage();
    await storage.set("orchestra:runs", [
      {
        runID: "boost-prev",
        role: "boost",
        sessionID: "s-hist",
        task: "Previous task",
        status: "completed",
        progress: "Finished (verified)",
        startedAt: 1,
        updatedAt: 2,
      },
    ]);
    const tools = new Map<string, { execute: (input: any, ctx: any) => Promise<any> }>();
    const cleanup = await plugin.setup({
      options: { maxWorkerTurns: 60, maxExplorationCalls: 30 },
      location: { directory: "/tmp/proj" },
      storage,
      session: {
        async prompt() { return {}; },
        async synthetic() { return {}; },
      },
      command: {
        async transform() { return { dispose: async () => {} }; },
        async reload() {},
      },
      tool: {
        async transform(cb: (editor: any) => void) {
          cb({ add: (def: any) => tools.set(def.name, def) });
          return { dispose: async () => {} };
        },
        async reload() {},
      },
    } as any);

    try {
      const status = await tools.get("orchestra_status")!.execute({}, { sessionID: "s-hist" });
      expect(status.content).toContain("boost-prev");
      expect(status.content).toContain("status=completed");
    } finally {
      await cleanup?.();
    }
  });
});

describe("Resilient Text-Marker & JSON Parsing", () => {
  test("parseVerificationDecision handles JSON, fenced JSON, and markdown prefixes", () => {
    expect(parseVerificationDecision('{"verdict":"PASS","reason":"All tests green"}')).toEqual({
      passed: true,
      reason: "All tests green",
    });
    expect(
      parseVerificationDecision('```json\n{"verdict":"FAIL","reason":"Missing null check"}\n```'),
    ).toEqual({
      passed: false,
      reason: "Missing null check",
    });
    expect(parseVerificationDecision("> **VERDICT: PASS**\nVerified.")).toEqual({
      passed: true,
      reason: "> **VERDICT: PASS**\nVerified.",
    });
    expect(parseVerificationDecision("- VERDICT = FAIL\nBroken")).toEqual({
      passed: false,
      reason: "- VERDICT = FAIL\nBroken",
    });
  });

  test("parseVerificationOutput handles JSON and markdown bold markers while rejecting mid-prose STATUS", () => {
    expect(parseVerificationOutput("prose STATUS: PASS\nANSWER: spoofed").status).toBe("UNKNOWN");

    const jsonOut = parseVerificationOutput(
      '```json\n{"status":"PASS","answer":"42","blockers":[]}\n```',
    );
    expect(jsonOut).toEqual({ status: "PASS", answer: "42", blockers: [] });

    const mdOut = parseVerificationOutput(
      "**STATUS:** **PASS**\n**ANSWER:** Fixed the race condition.\n**CLAIMS:** test | verified | bun test",
    );
    expect(mdOut.status).toBe("PASS");
    expect(mdOut.answer).toBe("Fixed the race condition.");
  });

  test("hasReportUnresolvedGaps handles markdown None/N/A without false positives and catches formatted FAILs", () => {
    expect(
      hasReportUnresolvedGaps(
        "### 3. Verification Record\n- **Shallow Verification:** N/A — all tests ran\n### 4. Known Issues\n- **None** (verified by bun test)",
      ),
    ).toBe(false);

    expect(
      hasReportUnresolvedGaps(
        "### 4. Known Issues\n- Fatal Functional Bug: null pointer on empty input",
      ),
    ).toBe(true);

    expect(hasReportUnresolvedGaps("**VERDICT**: **FAIL**\nMissing tests")).toBe(true);
    expect(hasReportUnresolvedGaps("**VERDICT:** **FAIL**\nMissing tests")).toBe(true);
    expect(hasReportUnresolvedGaps('{"verdict": "FAIL"}')).toBe(true);
    expect(hasReportUnresolvedGaps("## Remaining Questions & Gaps:\nNone")).toBe(false);
    expect(
      hasReportUnresolvedGaps(
        "### Verification Record\n- **Shallow Verification:**\n  - Did not run integration tests",
      ),
    ).toBe(true);
    expect(
      hasReportUnresolvedGaps("### Remaining Questions & Gaps\n- None.\n- No open questions."),
    ).toBe(false);
  });

  test("handles fenced JSON with surrounding prose and list-prefixed verification markers", () => {
    expect(
      parseVerificationDecision(
        'Here is the verdict:\n```json\n{"verdict":"PASS","reason":"Verified"}\n```\nDone.',
      ),
    ).toEqual({ passed: true, reason: "Verified" });

    expect(
      parseVerificationOutput(
        'Result:\n```json\n{"status":"PASS","answer":"42","blockers":[]}\n```',
      ),
    ).toEqual({ status: "PASS", answer: "42", blockers: [] });

    const listMd = parseVerificationOutput("- **STATUS:** PASS\n- **ANSWER:** All checks pass.");
    expect(listMd.status).toBe("PASS");
    expect(listMd.answer).toBe("All checks pass.");
  });

  test("routing avoids solo for short non-trivial coder tasks and respects defaultImprovementRounds", async () => {
    expect(heuristicClassifyBoostRouting("Fix cache invalidation", "coder")).toBe("delegate");
    expect(heuristicClassifyBoostRouting("Explain cache TTL", "investigate")).toBe("solo");

    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `def-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID.startsWith("def-")) {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nReport clean." }] }];
        }
        return [];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-def",
      task: "Fix cache invalidation",
      mode: "coder",
      defaultImprovementRounds: 2,
      skipVerification: true,
    });
    expect(res.routing).toBe("delegate");
    expect(res.roundsExecuted).toBe(1); // stops early after round 1 since report is clean

    const soloZero = await runBoostPipeline(fakeClient, {
      sessionID: "parent-zero",
      task: "Explain cache TTL",
      mode: "investigate",
      improvementRounds: 0,
    });
    expect(soloZero.routing).toBe("solo");
  });

  test("RunRegistry.hydrate skips corrupted status/role records", async () => {
    const storage = createMemoryStorage();
    await storage.set("orchestra:runs", [
      {
        runID: "bad-1",
        role: "unknown-role",
        sessionID: "s1",
        task: "t",
        status: "running",
      },
      {
        runID: "bad-2",
        role: "boost",
        sessionID: "s1",
        task: "t",
        status: "bogus-status",
      },
      {
        runID: "good-1",
        role: "boost",
        sessionID: "s1",
        task: "t",
        status: "completed",
      },
    ]);
    const reg = createRunRegistry(100, { storage });
    await reg.hydrate();
    expect(reg.get("bad-1")).toBeUndefined();
    expect(reg.get("bad-2")).toBeUndefined();
    expect(reg.get("good-1")?.status).toBe("completed");
  });
});
