import { afterEach, describe, expect, test } from "bun:test";
import {
  heuristicClassifyTeamwork,
  parseTeamworkArgs,
  parseTeamworkClassifierDecision,
} from "../src/parser.js";
import type { BoostSessionClient } from "../src/pipeline.js";
import { runTeamworkPipeline } from "../src/teamwork.js";
import { resetSessionRegistry } from "../src/session-registry.js";

afterEach(() => {
  resetSessionRegistry();
});

describe("parseTeamworkArgs", () => {
  test("parses mode, qa-rounds, workers, model, and task", () => {
    const parsed = parseTeamworkArgs(
      "--colosseum --workers=3 --qa-rounds=2 --model=openai/gpt-5 Compare Redis vs SQLite",
    );
    expect(parsed.mode).toBe("colosseum");
    expect(parsed.workers).toBe(3);
    expect(parsed.qaRounds).toBe(2);
    expect(parsed.modelOverride).toEqual({
      providerID: "openai",
      id: "gpt-5",
    });
    expect(parsed.task).toBe("Compare Redis vs SQLite");
  });

  test("defaults to auto mode when no flags are provided", () => {
    const parsed = parseTeamworkArgs("Refactor auth middleware");
    expect(parsed.mode).toBe("auto");
    expect(parsed.qaRounds).toBeUndefined();
    expect(parsed.workers).toBeUndefined();
    expect(parsed.task).toBe("Refactor auth middleware");
  });

  test("heuristicClassifyTeamwork classifies audit, discover, review, colosseum, and swe", () => {
    expect(heuristicClassifyTeamwork("Security audit of OAuth token storage")).toBe("audit");
    expect(heuristicClassifyTeamwork("Forensic compliance check on billing logs")).toBe("audit");
    expect(heuristicClassifyTeamwork("Explore how the session scheduler works")).toBe("discover");
    expect(heuristicClassifyTeamwork("Investigate root cause of memory spike")).toBe("discover");
    expect(heuristicClassifyTeamwork("PR review of the new caching layer")).toBe("review");
    expect(heuristicClassifyTeamwork("Compare Redis vs SQLite for session state")).toBe("colosseum");
    expect(heuristicClassifyTeamwork("Investigate and fix the broken login flow")).toBe("swe");
  });
});

describe("parseTeamworkClassifierDecision", () => {
  test("parses explicit labels and falls back to heuristics", () => {
    expect(parseTeamworkClassifierDecision("review", "fix bug")).toBe("review");
    expect(parseTeamworkClassifierDecision("colosseum", "fix bug")).toBe("colosseum");
    expect(parseTeamworkClassifierDecision("swe", "review docs")).toBe("swe");
    expect(
      parseTeamworkClassifierDecision("unknown", "Compare GraphQL vs REST tradeoffs"),
    ).toBe("colosseum");
    expect(
      parseTeamworkClassifierDecision("unknown", "Audit security of token parser"),
    ).toBe("audit");
    expect(
      parseTeamworkClassifierDecision("unknown", "Review PR for token parser"),
    ).toBe("review");
    expect(
      parseTeamworkClassifierDecision("unknown", "Implement retry backoff"),
    ).toBe("swe");
  });
});

describe("runTeamworkPipeline", () => {
  test("swe mode runs Implementer -> parallel Reviewer & Critic -> QA fix -> final Gate", async () => {
    const titles: string[] = [];
    const models: unknown[] = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async create(input) {
        counter++;
        titles.push(input.title ?? "");
        models.push(input.model);
        return { id: `tw-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        switch (input.sessionID) {
          case "tw-1":
            return [{ type: "assistant", content: [{ type: "text", text: "Implemented feature" }] }];
          case "tw-2":
            return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nLooks solid." }] }];
          case "tw-3":
            return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: FAIL\nEmpty input crashes." }] }];
          case "tw-4":
            return [{ type: "assistant", content: [{ type: "text", text: "QA fixed empty input + added test" }] }];
          default:
            return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nVerified." }] }];
        }
      },
      async generate() {
        return { text: "swe" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-tw-1",
      task: "Implement rate limiter",
      maxQaRounds: 1,
    });

    expect(res.mode).toBe("swe");
    expect(res.qaRoundsExecuted).toBe(1);
    expect(res.gateVerdict).toBe("PASS");
    expect(res.report).toBe("QA fixed empty input + added test");
    expect(res.childSessionIDs).toHaveLength(6);
    expect(models.every((m) => m === undefined)).toBe(true);
    expect(titles).toContain("Teamwork Implementer");
    expect(titles).toContain("Teamwork QA #1");
  });

  test("review mode runs parallel Reviewer + Critic then Track Synthesizer", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `rev-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "rev-1") {
          return [{ type: "assistant", content: [{ type: "text", text: "Reviewer findings" }] }];
        }
        if (input.sessionID === "rev-2") {
          return [{ type: "assistant", content: [{ type: "text", text: "Critic findings" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Executive Summary" }] }];
      },
      async generate() {
        return { text: "review" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-tw-2",
      task: "Review RFC architecture doc",
      mode: "review",
    });

    expect(res.mode).toBe("review");
    expect(res.gateVerdict).toBe("N/A");
    expect(res.report).toBe("Executive Summary");
    expect(res.childSessionIDs).toEqual(["rev-1", "rev-2", "rev-3"]);
  });

  test("colosseum mode runs competing contenders then Judge", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `col-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "col-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Verifier: Contender #2 claims verified" }] }];
        }
        if (input.sessionID === "col-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Judge Verdict: Contender #2 wins" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Proposal from ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "colosseum" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-tw-3",
      task: "Compare event sourcing vs CRUD",
      mode: "colosseum",
      workers: 3,
    });

    expect(res.mode).toBe("colosseum");
    expect(res.report).toBe("Judge Verdict: Contender #2 wins");
    expect(res.childSessionIDs).toHaveLength(5);
  });

  test("aborts immediately before calling generate when signal is already aborted", async () => {
    let called = false;
    const fakeClient: BoostSessionClient = {
      async create() {
        called = true;
        return { id: "tw-1" };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [];
      },
      async generate() {
        called = true;
        return { text: "swe" };
      },
    };

    const controller = new AbortController();
    controller.abort();

    await expect(
      runTeamworkPipeline(fakeClient, {
        sessionID: "parent-tw-abort",
        task: "Implement feature",
        signal: controller.signal,
      }),
    ).rejects.toThrow("Teamwork pipeline aborted.");
    expect(called).toBe(false);
  });

  test("parses --no-interview flag and injects scopingContext + persists milestones", async () => {
    const parsed = parseTeamworkArgs("--swe --no-interview Build auth module");
    expect(parsed.skipInterview).toBe(true);
    expect(parsed.task).toBe("Build auth module");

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

    const prompts: string[] = [];
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `tw-sc-${counter}` };
      },
      async prompt(input) {
        prompts.push(input.text);
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "tw-sc-2" || input.sessionID === "tw-sc-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nVerified." }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Implemented." }] }];
      },
      async generate() {
        return { text: "swe" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-tw-sc",
      task: "Build auth module",
      mode: "swe",
      scopingContext: "Use JWT with RS256 and 15m TTL",
      storage: fakeStorage,
    });

    expect(res.gateVerdict).toBe("PASS");
    expect(prompts[0]).toContain("<scoping_context>\nUse JWT with RS256 and 15m TTL\n</scoping_context>");
    const saved = store.get(`teamwork:run:${res.runId}`) as { status: string; mode: string };
    expect(saved.status).toBe("completed");
    expect(saved.mode).toBe("swe");
  });

  test("colosseum survives partial contender failure and proceeds to Judge", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `col-p-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        if (input.sessionID === "col-p-2") {
          throw new Error("contender 2 timed out");
        }
      },
      async context(input) {
        if (input.sessionID === "col-p-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Verifier checked surviving contenders" }] }];
        }
        if (input.sessionID === "col-p-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Judge picked Contender #1" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Proposal ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "colosseum" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-col-partial",
      task: "Compare architectures",
      mode: "colosseum",
      workers: 3,
    });

    expect(res.report).toBe("Judge picked Contender #1");
    expect(res.gateSummary).toContain("2/3");
    expect(res.gateSummary).toContain("1 failed");
    expect(res.childSessionIDs).toEqual(["col-p-1", "col-p-3", "col-p-4", "col-p-5"]);
  });

  test("parseTeamworkArgs supports [skip-interview] prefix on prompt", () => {
    const parsed1 = parseTeamworkArgs("[skip-interview] Build rate limiter");
    expect(parsed1.skipInterview).toBe(true);
    expect(parsed1.task).toBe("Build rate limiter");

    const parsed2 = parseTeamworkArgs("--swe [skip-interview] Fix race condition");
    expect(parsed2.mode).toBe("swe");
    expect(parsed2.skipInterview).toBe(true);
    expect(parsed2.task).toBe("Fix race condition");
  });

  test("review degrades gracefully on single worker failure and persists failed status when both fail", async () => {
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

    let counter = 0;
    const partialClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `rev-p-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        if (input.sessionID === "rev-p-2") {
          throw new Error("critic crashed");
        }
      },
      async context(input) {
        if (input.sessionID === "rev-p-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Synthesized from Reviewer" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Reviewer OK" }] }];
      },
      async generate() {
        return { text: "review" };
      },
    };

    const partialRes = await runTeamworkPipeline(partialClient, {
      sessionID: "parent-rev-partial",
      task: "Audit auth",
      mode: "review",
      storage: fakeStorage,
    });

    expect(partialRes.report).toBe("Synthesized from Reviewer");
    expect(partialRes.gateSummary).toContain("Critic failed");

    let failCounter = 0;
    const bothFailClient: BoostSessionClient = {
      async create() {
        failCounter++;
        return { id: `rev-f-${failCounter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {
        throw new Error("worker unavailable");
      },
      async context() {
        return [];
      },
      async generate() {
        return { text: "review" };
      },
    };

    await expect(
      runTeamworkPipeline(bothFailClient, {
        sessionID: "parent-rev-both-fail",
        task: "Audit auth",
        mode: "review",
        storage: fakeStorage,
      }),
    ).rejects.toThrow("Both Teamwork Review Track workers failed");

    const failedStates = [...store.values()].filter(
      (v) => (v as { status?: string })?.status === "failed",
    );
    expect(failedStates).toHaveLength(1);
  });

  test("clamps negative maxQaRounds to 0 and classifies using rawTask without scopingContext", async () => {
    let classifyPrompt = "";
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `clamp-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "clamp-1") {
          return [{ type: "assistant", content: [{ type: "text", text: "Implemented." }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nAll good." }] }];
      },
      async generate(input) {
        classifyPrompt = input.prompt;
        return { text: "swe" };
      },
    };

    const res = await runTeamworkPipeline(fakeClient, {
      sessionID: "parent-clamp",
      task: "Implement retry backoff",
      mode: "auto",
      maxQaRounds: -5,
      scopingContext: "Compare tradeoffs and review carefully",
    });

    expect(classifyPrompt).not.toContain("<scoping_context>");
    expect(res.gateVerdict).toBe("PASS");
    expect(res.qaRoundsExecuted).toBe(0);
    expect(res.childSessionIDs).toHaveLength(3);
  });

  test("settles sibling workers and degrades gracefully on single failure in discover, audit, and swe gate", async () => {
    for (const mode of ["discover", "audit", "swe"] as const) {
      let counter = 0;
      let siblingSettled = false;
      const failOnIndex = mode === "swe" ? 2 : 1;
      const slowIndex = failOnIndex + 1;

      // Deterministic synchronization (no wall-clock sleep): the slow
      // sibling's wait blocks on a gate the test releases explicitly, after
      // first proving the pipeline has NOT settled without it.
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
      let signalSlowWaiting!: () => void;
      const slowWaiting = new Promise<void>((resolve) => { signalSlowWaiting = resolve; });

      const fakeClient: BoostSessionClient = {
        async create() {
          counter++;
          return { id: `${mode}-s-${counter}` };
        },
        async prompt() {
          return {};
        },
        async wait(input) {
          if (input.sessionID === `${mode}-s-${failOnIndex}`) {
            throw new Error(`${mode} primary failed`);
          }
          if (input.sessionID === `${mode}-s-${slowIndex}`) {
            signalSlowWaiting();
            await slowGate;
            siblingSettled = true;
          }
        },
        async context() {
          return [{ type: "assistant", content: [{ type: "text", text: "OK" }] }];
        },
        async generate() {
          return { text: mode };
        },
      };

      const pipelinePromise = runTeamworkPipeline(fakeClient, {
        sessionID: `parent-${mode}-settle`,
        task: `Run ${mode}`,
        mode,
      });
      await slowWaiting;

      // The failing sibling has already thrown, but the pipeline must still
      // be waiting for the slow sibling (settle semantics).
      const settledEarly = await Promise.race([
        pipelinePromise.then(() => true, () => true),
        Promise.resolve(false),
      ]);
      expect(settledEarly).toBe(false);

      releaseSlow();
      const result = await pipelinePromise;
      // Single paired-worker failure no longer discards the surviving
      // sibling report: discover/audit synthesize from what remains, and
      // the SWE gate reports FAIL instead of throwing.
      if (mode === "swe") {
        expect(result.gateVerdict).toBe("FAIL");
      }
      expect(siblingSettled).toBe(true);
    }
  });

});
