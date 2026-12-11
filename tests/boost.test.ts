import { afterEach, describe, expect, test } from "bun:test";
import {
  extractAssistantText,
  parseBoostArgs,
  parseClassifierDecision,
  parseModelRef,
  parseVerificationDecision,
} from "../src/parser.js";
import { runBoostPipeline, type BoostSessionClient } from "../src/pipeline.js";
import { resetSessionRegistry } from "../src/session-registry.js";

afterEach(() => {
  resetSessionRegistry();
});

describe("parseBoostArgs", () => {
  test("parses flags and preserves task text", () => {
    const parsed = parseBoostArgs(
      "--investigate --rounds=2 --model=anthropic/claude-sonnet-4 Why does timeout happen?",
    );
    expect(parsed.mode).toBe("investigate");
    expect(parsed.rounds).toBe(2);
    expect(parsed.modelOverride).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
    });
    expect(parsed.task).toBe("Why does timeout happen?");
  });

  test("defaults to auto mode when no flags are passed", () => {
    const parsed = parseBoostArgs("Fix race condition in cache");
    expect(parsed.mode).toBe("auto");
    expect(parsed.rounds).toBeUndefined();
    expect(parsed.modelOverride).toBeUndefined();
    expect(parsed.task).toBe("Fix race condition in cache");
  });

  test("preserves multi-line and indented task text and validates numeric flags strictly", () => {
    const parsed = parseBoostArgs(
      "--coder --rounds=2abc Fix this:\n  line1\n    line2\n```ts\nconst x = 1;\n```",
    );
    expect(parsed.mode).toBe("coder");
    expect(parsed.rounds).toBeUndefined();
    expect(parsed.task).toBe("Fix this:\n  line1\n    line2\n```ts\nconst x = 1;\n```");
  });
});

describe("parseModelRef", () => {
  test("parses provider/model string and rejects invalid specs", () => {
    expect(parseModelRef("openai/gpt-5")).toEqual({
      providerID: "openai",
      id: "gpt-5",
    });
    expect(parseModelRef("ollama/qwen3:32b")).toEqual({
      providerID: "ollama",
      id: "qwen3:32b",
    });
    expect(parseModelRef("invalid-no-slash")).toBeUndefined();
  });
});

describe("extractAssistantText", () => {
  test("extracts latest assistant text parts", () => {
    const result = extractAssistantText([
      { type: "user", content: [{ type: "text", text: "hi" }] },
      { type: "assistant", content: [{ type: "text", text: "first" }] },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "thinking..." },
          { type: "text", text: "part 1" },
          { type: "text", text: "part 2" },
        ],
      },
    ]);
    expect(result.text).toBe("part 1\n\npart 2");
    expect(result.error).toBeUndefined();
  });

  test("skips trailing empty assistant messages when scanning backwards", () => {
    const result = extractAssistantText([
      { type: "assistant", content: [{ type: "text", text: "actual report" }] },
      { type: "assistant", content: [{ type: "tool_call" }] },
    ]);
    expect(result.text).toBe("actual report");
    expect(result.error).toBeUndefined();
  });
});

describe("decision parsers", () => {
  test("classifies model output and falls back cleanly", () => {
    expect(parseClassifierDecision("investigate", "fix bug")).toBe(
      "investigate",
    );
    expect(parseClassifierDecision("coder", "explain why")).toBe("coder");
    expect(
      parseClassifierDecision("unclear output", "Trace why timeouts spike"),
    ).toBe("investigate");
  });

  test("parses verification verdicts", () => {
    expect(parseVerificationDecision("VERDICT: PASS\nLooks good").passed).toBe(
      true,
    );
    expect(
      parseVerificationDecision("VERDICT: FAIL\nMissing edge case test").passed,
    ).toBe(false);
    expect(
      parseVerificationDecision(
        "VERDICT: FAIL\nUnit tests had VERDICT: PASS but integration failed",
      ).passed,
    ).toBe(false);
    expect(
      parseVerificationDecision("No tests passed\nVERDICT: FAIL").passed,
    ).toBe(false);
    expect(
      parseVerificationDecision("Bypassed auth check").passed,
    ).toBe(false);
    expect(
      parseVerificationDecision("**VERDICT: PASS**\nAll checks verified.").passed,
    ).toBe(true);
    expect(
      parseVerificationDecision("Spot-check complete.\nVERDICT: **PASS**\nAll good.").passed,
    ).toBe(true);
  });
});

describe("runBoostPipeline", () => {
  test("inherits parent model on child create and runs 3 phases", async () => {
    const calls: Array<{
      title?: string;
      model?: unknown;
      prompt: string;
    }> = [];
    const parentModel = { providerID: "neko", id: "deepseek-v4.1-flash-1017" };
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { model: parentModel };
      },
      async create(input) {
        counter++;
        calls.push({ title: input.title, model: input.model, prompt: "" });
        return { id: `child-${counter}` };
      },
      async prompt(input) {
        const idx = Number(input.sessionID.replace("child-", "")) - 1;
        calls[idx].prompt = input.text;
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "child-1") {
          return [{ type: "assistant", content: [{ type: "text", text: "L0 candidate fix" }] }];
        }
        if (input.sessionID === "child-2") {
          return [{ type: "assistant", content: [{ type: "text", text: "Improved verified fix" }] }];
        }
        return [
          {
            type: "assistant",
            content: [{ type: "text", text: "VERDICT: PASS\nAll requirements verified." }],
          },
        ];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const progressUpdates: string[] = [];
    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-1",
      task: "Fix deadlock in connection pool",
      improvementRounds: 1,
      onProgress: (s) => {
        progressUpdates.push(s);
      },
    });

    expect(res.mode).toBe("coder");
    expect(res.roundsExecuted).toBe(1);
    expect(res.verificationVerdict).toBe("PASS");
    expect(res.report).toBe("Improved verified fix");
    expect(res.childSessionIDs).toEqual(["child-1", "child-2", "child-3"]);
    expect(calls.map((c) => c.model)).toEqual([parentModel, parentModel, parentModel]);
    expect(calls[1].prompt).toContain("<original_task>");
    expect(calls[1].prompt).toContain("<prior_attempt>\nL0 candidate fix\n</prior_attempt>");
    expect(progressUpdates.length).toBeGreaterThanOrEqual(3);
  });

  test("runs targeted fix round when orchestrator spot-check fails", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `child-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "child-1") {
          return [{ type: "assistant", content: [{ type: "text", text: "L0 report" }] }];
        }
        if (input.sessionID === "child-2") {
          return [{ type: "assistant", content: [{ type: "text", text: "Imp #1 report" }] }];
        }
        if (input.sessionID === "child-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: FAIL\nNull input not tested" }] }];
        }
        if (input.sessionID === "child-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Fixed null input + tests" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nVerified." }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-2",
      task: "Handle null input in parser",
      improvementRounds: 1,
      maxExtraVerificationRounds: 1,
    });

    expect(res.verificationVerdict).toBe("PASS");
    expect(res.roundsExecuted).toBe(2);
    expect(res.report).toBe("Fixed null input + tests");
    expect(res.childSessionIDs).toHaveLength(5);
  });

  test("aborts immediately before calling generate when signal is already aborted", async () => {
    let called = false;
    const fakeClient: BoostSessionClient = {
      async create() {
        called = true;
        return { id: "child-1" };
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
        return { text: "coder" };
      },
    };

    const controller = new AbortController();
    controller.abort();

    await expect(
      runBoostPipeline(fakeClient, {
        sessionID: "parent-abort",
        task: "Fix bug",
        signal: controller.signal,
      }),
    ).rejects.toThrow("Boost pipeline aborted.");
    expect(called).toBe(false);
  });

  test("resolves and passes parent session active model to all child sessions", async () => {
    const parentModel = { providerID: "neko", id: "deepseek-v4.1-flash-1017" };
    const createdModels: Array<unknown> = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get(input) {
        expect(input.sessionID).toBe("parent-with-model");
        return { model: parentModel };
      },
      async create(input) {
        counter++;
        createdModels.push(input.model);
        return { id: `child-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "child-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nOk" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Worker output" }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    const res = await runBoostPipeline(fakeClient, {
      sessionID: "parent-with-model",
      task: "Implement feature",
      improvementRounds: 1,
    });

    expect(res.verificationVerdict).toBe("PASS");
    expect(createdModels).toEqual([parentModel, parentModel, parentModel]);
  });

  test("prefers explicit modelOverride over parent session model", async () => {
    const parentModel = { providerID: "neko", id: "deepseek-v4.1-flash-1017" };
    const overrideModel = { providerID: "anthropic", id: "claude-sonnet-4" };
    const createdModels: Array<unknown> = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { model: parentModel };
      },
      async create(input) {
        counter++;
        createdModels.push(input.model);
        return { id: `child-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "child-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nOk" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: "Worker output" }] }];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    await runBoostPipeline(fakeClient, {
      sessionID: "parent-with-model",
      task: "Implement feature",
      improvementRounds: 1,
      modelOverride: overrideModel,
    });

    expect(createdModels).toEqual([overrideModel, overrideModel, overrideModel]);
  });

  test("interrupts child session and settles promptly when aborted during wait", async () => {
    const interrupted: string[] = [];
    const controller = new AbortController();

    const fakeClient: BoostSessionClient = {
      async create() {
        return { id: "child-abort-wait" };
      },
      async prompt() {
        return {};
      },
      async wait() {
        // Trigger abort on the next microtask while wait remains pending:
        // deterministic without a wall-clock timer.
        queueMicrotask(() => controller.abort());
        await new Promise(() => {});
      },
      async interrupt(input) {
        interrupted.push(input.sessionID);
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
        sessionID: "parent-abort-wait",
        task: "Long task",
        mode: "coder",
        signal: controller.signal,
      }),
    ).rejects.toThrow("Boost DeepCoder L0 aborted.");
    expect(interrupted).toEqual(["child-abort-wait"]);
  });

  test("fails worker when assistant message has an error even with partial text", async () => {
    const fakeClient: BoostSessionClient = {
      async create() {
        return { id: "child-partial-err" };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [
          {
            type: "assistant",
            content: [{ type: "text", text: "Starting analysis..." }],
            error: { message: "rate limit exceeded" },
          },
        ];
      },
      async generate() {
        return { text: "coder" };
      },
    };

    await expect(
      runBoostPipeline(fakeClient, {
        sessionID: "parent-partial-err",
        task: "Fix bug",
        mode: "coder",
      }),
    ).rejects.toThrow('Worker "Boost DeepCoder L0" failed: rate limit exceeded');
  });
});
