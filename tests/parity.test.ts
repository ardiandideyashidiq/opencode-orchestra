import { afterEach, describe, expect, test } from "bun:test";
import {
  checkPeerWait,
  getBoardHead,
  parseMentions,
  postToBoard,
  readBoard,
  type PluginStorage,
} from "../src/board.js";
import {
  extractConversationContext,
  hasReportUnresolvedGaps,
  mergeAdditionalContext,
} from "../src/context.js";
import { parseTeamworkArgs } from "../src/parser.js";
import { runBoostPipeline, type BoostSessionClient } from "../src/pipeline.js";
import {
  advanceSwarmWorkerOnOwnPost,
  applyContextHook,
  applyIdleParkGuardHook,
  clearCoordinatorOnIdle,
  getSwarmWorkerSession,
  isCoordinatorSession,
  registerCoordinatorSession,
  registerReadOnlySession,
  registerSwarmWorkerSession,
  resetSessionRegistry,
  unregisterCoordinatorSession,
  unregisterReadOnlySession,
  unregisterSwarmWorkerSession,
} from "../src/session-registry.js";
import { runTeamworkPipeline } from "../src/teamwork.js";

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

afterEach(() => {
  resetSessionRegistry();
});

describe("Conversation Context & Parity Helpers (src/context.ts)", () => {
  test("extractConversationContext captures prior turns and omits current trailing user trigger", async () => {
    const client = {
      async context() {
        return [
          { type: "user", content: [{ type: "text", text: "Where is the agy binary?" }] },
          { type: "assistant", content: [{ type: "text", text: "It is at /home/rd/.local/bin/agy" }] },
          { type: "user", content: [{ type: "text", text: "/boost compare it with our plugin" }] },
        ];
      },
    };

    const summary = await extractConversationContext(client, "parent-1");
    expect(summary).toContain("Where is the agy binary?");
    expect(summary).toContain("/home/rd/.local/bin/agy");
    expect(summary).not.toContain("/boost compare it with our plugin");
  });

  test("extractConversationContext drops active orchestrator user prompt even when followed by assistant tool-call message", async () => {
    const client = {
      async context() {
        return [
          { type: "user", content: [{ type: "text", text: "Earlier question about auth" }] },
          { type: "assistant", content: [{ type: "text", text: "Auth uses JWT in src/auth.ts" }] },
          { type: "user", content: [{ type: "text", text: "You are the Boost Orchestrator. Call the `boost` tool..." }] },
          { type: "assistant", content: [{ type: "text", text: "Calling boost tool now." }] },
        ];
      },
    };

    const summary = await extractConversationContext(client, "parent-2");
    expect(summary).toContain("Earlier question about auth");
    expect(summary).toContain("Auth uses JWT in src/auth.ts");
    expect(summary).not.toContain("You are the Boost Orchestrator");
    expect(summary).not.toContain("Calling boost tool now.");
  });

  test("mergeAdditionalContext prefers explicit or merges cleanly", () => {
    expect(mergeAdditionalContext("Explicit ctx", undefined)).toBe("Explicit ctx");
    expect(mergeAdditionalContext(undefined, "Parent ctx")).toBe("Parent ctx");
    expect(mergeAdditionalContext("Explicit", "Parent")).toContain("Prior Conversation Excerpt");
  });

  test("hasReportUnresolvedGaps flags Fatal Functional Bug, Shallow Verification, Critical/Blocking, and FAIL verdicts", () => {
    const withFatal = "## 4. Known Issues\n- `Fatal Functional Bug` — crashes on empty input\n## 5. Untested Edge Cases";
    const withShallow = "## 4. Known Issues\n- `Shallow Verification` — only eyeballed\n## 5. Untested Edge Cases";
    const withCritical = "## 4. Known Issues\n- Critical: auth bypass on empty token\n## 5. Untested Edge Cases";
    const withShallowVerification = "## 3. Verification Record\n- **Shallow Verification:** Manual smoke test only\n## 4. Known Issues\nNone";
    const clean = "## 3. Verification Record\n- **Deep Verification:** All 50 tests pass\n- **Shallow Verification:** None\n## 4. Known Issues\nNone\n## 5. Untested Edge Cases";
    expect(hasReportUnresolvedGaps(withFatal)).toBe(true);
    expect(hasReportUnresolvedGaps(withShallow)).toBe(true);
    expect(hasReportUnresolvedGaps(withCritical)).toBe(true);
    expect(hasReportUnresolvedGaps(withShallowVerification)).toBe(true);
    expect(hasReportUnresolvedGaps(clean)).toBe(false);
  });

  test("hasReportUnresolvedGaps stops Remaining Questions & Gaps at next ### heading", () => {
    const report = "### Remaining Questions & Gaps\nNone.\n\n### Verdict\nPASS";
    expect(hasReportUnresolvedGaps(report)).toBe(false);
  });
});

describe("Boost Parity: Context Awareness & Verbatim Task on Retry", () => {
  test("forwards parent conversation context and keeps <original_task> verbatim on retry", async () => {
    let counter = 0;
    const prompts: string[] = [];

    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `b-${counter}` };
      },
      async prompt(input) {
        prompts.push(input.text);
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "parent-ctx") {
          return [
            { type: "user", content: [{ type: "text", text: "Target binary is /usr/local/bin/agy" }] },
            { type: "assistant", content: [{ type: "text", text: "Noted." }] },
            { type: "user", content: [{ type: "text", text: "/boost fix the parser" }] },
          ];
        }
        if (input.sessionID === "b-2") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: FAIL\nMissing null check" }] }];
        }
        if (input.sessionID === "b-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nAll good" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Report OK" }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-ctx",
      task: "Fix the parser",
      mode: "coder",
      improvementRounds: 0,
      maxExtraVerificationRounds: 1,
    });

    expect(res.verificationVerdict).toBe("PASS");
    // L0 prompt received prior parent conversation context
    expect(prompts[0]).toContain("<additional_context>");
    expect(prompts[0]).toContain("/usr/local/bin/agy");
    // Retry fix prompt kept <original_task> strictly verbatim and placed feedback in <orchestrator_feedback>
    const fixPrompt = prompts[2]!;
    expect(fixPrompt).toContain("<original_task>\nFix the parser\n</original_task>");
    expect(fixPrompt).toContain("<orchestrator_feedback>\nVERDICT: FAIL\nMissing null check\n</orchestrator_feedback>");
  });
});

describe("Teamwork Parity: Discover & Audit Tracks", () => {
  test("parses --discover and --audit flags", () => {
    expect(parseTeamworkArgs("--discover explore auth").mode).toBe("discover");
    expect(parseTeamworkArgs("--audit verify spec").mode).toBe("audit");
  });

  test("runs discover track (Explorer + Empirical Challenger -> Knowledge Curator)", async () => {
    let counter = 0;
    const titles: string[] = [];
    const fakeClient: BoostSessionClient = {
      async create(input) {
        counter++;
        titles.push(input.title ?? "");
        return { id: `disc-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "disc-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Curated Knowledge Brief" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Output ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "discover" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-disc",
      task: "Explore caching behavior",
      mode: "discover",
      additionalContext: "Focus on Redis TTL",
    });

    expect(res.mode).toBe("discover");
    expect(res.report).toBe("Curated Knowledge Brief");
    expect(titles).toEqual([
      "Teamwork Explorer",
      "Teamwork Empirical Challenger",
      "Teamwork Knowledge Curator",
    ]);
  });

  test("runs audit track (Forensic Auditor + Victory Auditor -> Audit Synthesizer)", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `aud-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "aud-1" || input.sessionID === "aud-2") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nVerified" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Final Audit Report" }] }];
      },
      async generate() {
        return { text: "audit" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-aud",
      task: "Audit release claims",
      mode: "audit",
    });

    expect(res.mode).toBe("audit");
    expect(res.gateVerdict).toBe("PASS");
    expect(res.report).toBe("Final Audit Report");
  });
});

describe("Swarm Board Parity: getBoardHead & checkPeerWait", () => {
  test("tracks board head and unread peer messages accurately", async () => {
    const storage = createMemoryStorage();
    await postToBoard(storage, "b1", { author: "coordinator", to: "all", message: "Start" });
    await postToBoard(storage, "b1", { author: "worker-1", to: "worker-2", message: "Check auth.ts" });
    await postToBoard(storage, "b1", { author: "worker-2", to: "worker-1", message: "Done" });

    const head = await getBoardHead(storage, "b1");
    expect(head.latestSeq).toBe(3);
    expect(head.totalPosts).toBe(3);
    expect(head.authors).toEqual(["coordinator", "worker-1", "worker-2"]);

    const waitW2 = await checkPeerWait(storage, "b1", "worker-2", 1);
    expect(waitW2.hasUnreadPeerActivity).toBe(true);
    expect(waitW2.unreadForWorker).toHaveLength(1);
    expect(waitW2.unreadForWorker[0]?.message).toBe("Check auth.ts");

    const waitW2After = await checkPeerWait(storage, "b1", "worker-2", 3);
    expect(waitW2After.hasUnreadPeerActivity).toBe(false);
  });
});

describe("Runtime Hooks: Read-Only Enforcement & Swarm Park-Guard (src/session-registry.ts)", () => {
  test("applyContextHook strips mutating tools on read-only sessions and leaves others intact", async () => {
    registerReadOnlySession("ro-sess");
    try {
      const roEvent = {
        sessionID: "ro-sess",
        system: [] as Array<{ type: string; text?: string }>,
        tools: {
          read: {},
          grep: {},
          write: {},
          edit: {},
          patch: {},
          bash: {},
          shell: {},
          run_command: {},
        } as Record<string, unknown>,
      };
      await applyContextHook(roEvent);
      expect(Object.keys(roEvent.tools).sort()).toEqual(["grep", "read"]);

      const rwEvent = {
        sessionID: "coder-sess",
        system: [] as Array<{ type: string; text?: string }>,
        tools: { read: {}, write: {}, edit: {} } as Record<string, unknown>,
      };
      await applyContextHook(rwEvent);
      expect(Object.keys(rwEvent.tools).sort()).toEqual(["edit", "read", "write"]);
    } finally {
      unregisterReadOnlySession("ro-sess");
    }
  });

  test("applyContextHook injects live board-head update and applyIdleParkGuardHook wakes worker on unread peer post", async () => {
    const storage = createMemoryStorage();
    await postToBoard(storage, "b-guard", {
      author: "worker-1",
      to: "worker-2",
      message: "Found race condition in cache.ts",
    });

    registerSwarmWorkerSession("sw-sess-2", "b-guard", "worker-2");
    try {
      const ctxEvent = {
        sessionID: "sw-sess-2",
        system: [] as Array<{ type: string; text?: string }>,
        tools: {},
      };
      await applyContextHook(ctxEvent, storage);
      expect(ctxEvent.system).toHaveLength(1);
      expect(ctxEvent.system[0]?.text).toContain('boardId="b-guard"');
      expect(ctxEvent.system[0]?.text).toContain("latestSeq=1");

      const syntheticCalls: Array<{ sessionID: string; text: string; resume?: boolean }> = [];
      const woken1 = await applyIdleParkGuardHook(
        { sessionID: "sw-sess-2" },
        storage,
        {
          async synthetic(input) {
            syntheticCalls.push(input);
            return {};
          },
        },
      );
      expect(woken1).toBe(true);
      expect(syntheticCalls).toHaveLength(1);
      expect(syntheticCalls[0]?.text).toContain("Found race condition in cache.ts");
      expect(syntheticCalls[0]?.resume).toBe(true);

      // Second idle with no new posts should allow worker to park
      const woken2 = await applyIdleParkGuardHook(
        { sessionID: "sw-sess-2" },
        storage,
        {
          async synthetic(input) {
            syntheticCalls.push(input);
            return {};
          },
        },
      );
      expect(woken2).toBe(false);
      expect(syntheticCalls).toHaveLength(1);
    } finally {
      unregisterSwarmWorkerSession("sw-sess-2");
    }
  });

  test("applyIdleParkGuardHook does not falsely wake on coordinator seed post when initialSeenSeq is set", async () => {
    const store = new Map<string, unknown>();
    const storage = {
      async get(key: string) {
        return store.get(key);
      },
      async set(key: string, value: unknown) {
        store.set(key, value);
      },
      async remove(key: string) {
        store.delete(key);
      },
    };

    const seed = await postToBoard(storage, "b-seed", {
      author: "coordinator",
      to: "all",
      message: "Mission seed",
    });

    registerSwarmWorkerSession("sw-seed-1", "b-seed", "worker-1", seed.seq);
    try {
      const syntheticCalls: unknown[] = [];
      const woken = await applyIdleParkGuardHook(
        { sessionID: "sw-seed-1" },
        storage,
        {
          async synthetic(input) {
            syntheticCalls.push(input);
            return {};
          },
        },
      );
      expect(woken).toBe(false);
      expect(syntheticCalls).toHaveLength(0);
    } finally {
      unregisterSwarmWorkerSession("sw-seed-1");
    }
  });

  test("Teamwork keeps <original_task> strictly verbatim when additionalContext and scopingContext are provided", async () => {
    let counter = 0;
    const prompts: string[] = [];
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `verb-${counter}` };
      },
      async prompt(input) {
        prompts.push(input.text);
        return {};
      },
      async wait() {},
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nOk" }] }];
      },
      async generate() {
        return { text: "review" };
      },
    };

    await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-verb",
      task: "Review auth middleware",
      mode: "review",
      additionalContext: "Earlier turn discussed JWT rotation",
      scopingContext: "Focus on token expiry only",
    });

    expect(prompts[0]).toContain("<original_task>\nReview auth middleware\n</original_task>");
    expect(prompts[0]).toContain("<additional_context>\nEarlier turn discussed JWT rotation");
    expect(prompts[0]).toContain("<scoping_context>\nFocus on token expiry only\n</scoping_context>");
  });

  test("applyContextHook injects Coordinator Role Reminder for active coordinator sessions", async () => {
    registerCoordinatorSession("coord-sess", "boost");
    try {
      const event = {
        sessionID: "coord-sess",
        system: [] as Array<{ type: string; text?: string }>,
        tools: {},
      };
      await applyContextHook(event);
      expect(event.system).toHaveLength(1);
      expect(event.system[0]?.text).toContain("Orchestrator Role Reminder (boost)");
    } finally {
      unregisterCoordinatorSession("coord-sess");
    }

    const afterEvent = {
      sessionID: "coord-sess",
      system: [] as Array<{ type: string; text?: string }>,
      tools: {},
    };
    await applyContextHook(afterEvent);
    expect(afterEvent.system).toHaveLength(0);
  });

  test("coordinatorSessions auto-expires by maxInjections, TTL, and experimental.idle", async () => {
    const baseTime = 1_000_000;

    // 1. Bounded by maxInjections
    registerCoordinatorSession("coord-max", "boost", {
      maxInjections: 2,
      now: baseTime,
    });
    const ev1 = { sessionID: "coord-max", system: [] as Array<{ type: string; text?: string }>, tools: {} };
    const ev2 = { sessionID: "coord-max", system: [] as Array<{ type: string; text?: string }>, tools: {} };
    const ev3 = { sessionID: "coord-max", system: [] as Array<{ type: string; text?: string }>, tools: {} };
    await applyContextHook(ev1, undefined, baseTime + 100);
    await applyContextHook(ev2, undefined, baseTime + 200);
    await applyContextHook(ev3, undefined, baseTime + 300);
    expect(ev1.system).toHaveLength(1);
    expect(ev2.system).toHaveLength(1);
    expect(ev3.system).toHaveLength(0);
    expect(isCoordinatorSession("coord-max", baseTime + 300)).toBe(false);

    // 2. Bounded by TTL
    registerCoordinatorSession("coord-ttl", "teamwork", {
      ttlMs: 5_000,
      now: baseTime,
    });
    expect(isCoordinatorSession("coord-ttl", baseTime + 1_000)).toBe(true);
    const evExpired = { sessionID: "coord-ttl", system: [] as Array<{ type: string; text?: string }>, tools: {} };
    await applyContextHook(evExpired, undefined, baseTime + 5_000);
    expect(evExpired.system).toHaveLength(0);
    expect(isCoordinatorSession("coord-ttl", baseTime + 5_000)).toBe(false);

    // 3. Cleared on experimental.idle for boost/swarm, preserved for active teamwork
    registerCoordinatorSession("coord-boost-idle", "boost", { now: baseTime });
    registerCoordinatorSession("coord-swarm-idle", "swarm", { now: baseTime });
    registerCoordinatorSession("coord-tw-idle", "teamwork", { ttlMs: 5_000, now: baseTime });
    expect(clearCoordinatorOnIdle("coord-boost-idle", baseTime + 100)).toBe(true);
    expect(clearCoordinatorOnIdle("coord-swarm-idle", baseTime + 100)).toBe(true);
    expect(clearCoordinatorOnIdle("coord-tw-idle", baseTime + 100)).toBe(false);
    expect(isCoordinatorSession("coord-boost-idle", baseTime + 100)).toBe(false);
    expect(isCoordinatorSession("coord-swarm-idle", baseTime + 100)).toBe(false);
    expect(isCoordinatorSession("coord-tw-idle", baseTime + 100)).toBe(true);
    // Teamwork is cleared on idle once TTL expires
    expect(clearCoordinatorOnIdle("coord-tw-idle", baseTime + 5_000)).toBe(true);
    expect(isCoordinatorSession("coord-tw-idle", baseTime + 5_000)).toBe(false);
  });

  test("runBoostPipeline stops improvement rounds early when report has no unresolved gaps", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `early-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "early-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nClean." }] }];
        }
        return [
          {
            type: "assistant",
            content: [
              {
                type: "text",
                text: "## 3. Verification Record\n- Deep Verification: All tests pass\n- Shallow Verification: None\n## 4. Known Issues\nNone",
              },
            ],
          },
        ];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-early",
      task: "Fix parser",
      mode: "coder",
      improvementRounds: 3,
      maxExtraVerificationRounds: 0,
    });

    expect(res.roundsExecuted).toBe(1);
    expect(res.verificationVerdict).toBe("PASS");
  });

  test("Swarm board supports multi-channel filtering and @mention peer routing", async () => {
    const storage = createMemoryStorage();
    expect(parseMentions("cc @worker-2 and @worker-3 (not email@example.com)")).toEqual([
      "worker-2",
      "worker-3",
    ]);

    await postToBoard(storage, "b-chan", {
      author: "worker-1",
      channel: "findings",
      to: "worker-3",
      message: "Found schema mismatch, alerting @worker-2 as well",
    });
    await postToBoard(storage, "b-chan", {
      author: "worker-1",
      channel: "blockers",
      message: "Blocked on migration",
    });

    const findings = await readBoard(storage, "b-chan", 0, "findings");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.channel).toBe("findings");

    const head = await getBoardHead(storage, "b-chan");
    expect(head.channels.sort()).toEqual(["blockers", "findings"]);

    // Even though post #1 had to="worker-3", @worker-2 mention makes it visible in checkPeerWait for worker-2
    const wait = await checkPeerWait(storage, "b-chan", "worker-2", 0);
    expect(wait.hasUnreadPeerActivity).toBe(true);
    expect(wait.unreadForWorker.map((p) => p.seq)).toEqual([1, 2]);
  });

  test("hasReportUnresolvedGaps avoids false positives on negated None parentheticals", () => {
    expect(
      hasReportUnresolvedGaps(
        "## 3. Verification Record\n- **Deep Verification:** bun test\n- **Shallow Verification:** None.\n\n## 4. Known Issues\n- None (no Fatal Functional Bug or Critical issues found).",
      ),
    ).toBe(false);
  });

  test("hasReportUnresolvedGaps detects non-empty Remaining Questions & Gaps and preserves multi-round --investigate", async () => {
    expect(
      hasReportUnresolvedGaps(
        "## Findings\nAll good\n\n## Remaining Questions & Gaps\n- Need to trace token refresh edge case",
      ),
    ).toBe(true);
    expect(
      hasReportUnresolvedGaps(
        "## Findings\nAll good\n\n### Remaining Questions & Gaps\n- Verify edge case",
      ),
    ).toBe(true);
    expect(
      hasReportUnresolvedGaps(
        "## Findings\nAll good\n\n## **Remaining Questions & Gaps**\n- Check fallback path",
      ),
    ).toBe(true);
    expect(
      hasReportUnresolvedGaps(
        "## Findings\nAll good\n\n## Remaining Questions & Gaps\nNone.",
      ),
    ).toBe(false);

    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `inv-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "inv-1") {
          return [{ type: "assistant", content: [{ type: "text", text: "Initial investigation" }] }];
        }
        if (input.sessionID === "inv-2") {
          return [
            {
              type: "assistant",
              content: [
                {
                  type: "text",
                  text: "## Findings\nFound race.\n## Remaining Questions & Gaps\n- Verify retry backoff under load",
                },
              ],
            },
          ];
        }
        if (input.sessionID === "inv-3") {
          return [
            {
              type: "assistant",
              content: [
                {
                  type: "text",
                  text: "## Findings\nVerified retry backoff.\n## Remaining Questions & Gaps\nNone",
                },
              ],
            },
          ];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nComplete." }] }];
      },
      async generate() {
        return { text: "" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-inv",
      task: "Investigate retry storm",
      mode: "investigate",
      improvementRounds: 3,
      maxExtraVerificationRounds: 0,
    });

    expect(res.roundsExecuted).toBe(2);
    expect(res.verificationVerdict).toBe("PASS");
  });

  test("advanceSwarmWorkerOnOwnPost advances lastSeenSeq only when caught up", async () => {
    const storage = createMemoryStorage();
    registerSwarmWorkerSession("sw-own-1", "board-own", "worker-1", 0);
    registerSwarmWorkerSession("sw-own-2", "board-own", "worker-2", 0);
    try {
      const p1 = await postToBoard(storage, "board-own", {
        author: "worker-1",
        message: "My own post",
      });
      // worker-1 was at 0 === p1.seq - 1 -> advances to 1
      advanceSwarmWorkerOnOwnPost("board-own", "worker-1", p1.seq);
      expect(getSwarmWorkerSession("sw-own-1")?.lastSeenSeq).toBe(1);

      // Context hook for worker-1 should NOT emit a self-notification
      const ev1 = { sessionID: "sw-own-1", system: [] as Array<{ type: string; text?: string }>, tools: {} };
      await applyContextHook(ev1, storage);
      expect(ev1.system).toHaveLength(0);

      // worker-2 is still at 0, posts p2 (seq=2): lastSeenSeq (0) !== p2.seq - 1 (1) -> stays 0
      const p2 = await postToBoard(storage, "board-own", {
        author: "worker-2",
        message: "Second post before reading p1",
      });
      advanceSwarmWorkerOnOwnPost("board-own", "worker-2", p2.seq);
      expect(getSwarmWorkerSession("sw-own-2")?.lastSeenSeq).toBe(0);
    } finally {
      unregisterSwarmWorkerSession("sw-own-1");
      unregisterSwarmWorkerSession("sw-own-2");
    }
  });

  test("runBoostPipeline uses generalized unresolved-gap feedback message on spot-check retry", async () => {
    let counter = 0;
    const prompts: string[] = [];
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `gap-${counter}` };
      },
      async prompt(input) {
        prompts.push(input.text);
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "gap-1") {
          return [{ type: "assistant", content: [{ type: "text", text: "Initial work" }] }];
        }
        if (input.sessionID === "gap-2") {
          return [
            {
              type: "assistant",
              content: [
                {
                  type: "text",
                  text: "## 3. Verification Record\n- Shallow Verification: Manual eyeball only\n## 4. Known Issues\nNone",
                },
              ],
            },
          ];
        }
        if (input.sessionID === "gap-3" || input.sessionID === "gap-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nLooks ok." }] }];
        }
        return [
          {
            type: "assistant",
            content: [
              {
                type: "text",
                text: "## 3. Verification Record\n- Deep Verification: Full test suite\n- Shallow Verification: None\n## 4. Known Issues\nNone",
              },
            ],
          },
        ];
      },
      async generate() {
        return { text: "" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-gap",
      task: "Fix cache",
      mode: "coder",
      improvementRounds: 1,
      maxExtraVerificationRounds: 1,
    });

    expect(res.verificationVerdict).toBe("PASS");
    expect(prompts[3]).toContain("Worker report still contains unresolved gaps");
    expect(prompts[3]).not.toContain("still lists a Fatal Functional Bug");
  });
});
