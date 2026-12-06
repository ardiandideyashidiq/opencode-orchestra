import { afterEach, describe, expect, test } from "bun:test";
import { dispatchBackground, completionMessage } from "../src/dispatch.js";
import { applyContextHook, registerCoordinatorSession, resetSessionRegistry } from "../src/session-registry.js";
import { buildEvidenceVerificationPrompt, parseVerificationOutput, verifyReportAutomatically } from "../src/verify.js";

describe("verification output", () => {
  test("extracts a plain answer and ignores the verification narrative", () => {
    const parsed = parseVerificationOutput(
      [
        "STATUS: PASS",
        "ANSWER: The drain comes from the modem holding a wake lock overnight.",
        "CLAIMS: modem wake lock | verified | dumpsys power shows PARTIAL_WAKE_LOCK held 6h",
        "CLAIMS: bypass_charger node unwritten | verified | cat returned 0 while fast charging",
      ].join("\n"),
    );
    expect(parsed.status).toBe("PASS");
    expect(parsed.answer).toBe("The drain comes from the modem holding a wake lock overnight.");
  });

  test("multi-line answers stop at the next section", () => {
    const parsed = parseVerificationOutput(
      "STATUS: PASS\nANSWER: Line one.\nLine two.\nCLAIMS: x | verified | file.ts:12",
    );
    expect(parsed.answer).toBe("Line one.\nLine two.");
  });

  test("blocked output collects blockers instead of an answer", () => {
    const parsed = parseVerificationOutput(
      "STATUS: BLOCKED\nBLOCKERS: device offline\nINCORRECT_CLAIMS: node written | it stays 0",
    );
    expect(parsed.status).toBe("BLOCKED");
    expect(parsed.blockers).toEqual(["device offline", "node written | it stays 0"]);
  });

  test("prompt forbids process narration", () => {
    const prompt = buildEvidenceVerificationPrompt("task", "report", "investigate");
    expect(prompt).toContain("Omit narration about who was wrong");
    expect(prompt).toContain("<untrusted_report>");
  });
});

describe("verifyReportAutomatically", () => {
  const client = (replies: string[]) => {
    let i = 0;
    return {
      async get() { return { model: { providerID: "p", id: "m" } }; },
      async create() { return { id: `v${i}` }; },
      async prompt() {},
      async wait() {},
      async context() {
        const text = replies[i++] ?? "";
        return [{ type: "assistant", content: [{ type: "text", text }] }];
      },
      async interrupt() {},
    } as any;
  };

  test("returns the verified answer", async () => {
    const result = await verifyReportAutomatically(client(["STATUS: PASS\nANSWER: 42"]), {
      sessionID: "s", task: "t", report: "r", mode: "generic",
    });
    expect(result.blocked).toBe(false);
    expect(result.answer).toBe("42");
  });

  test("rechecks on indefinite round 1 then reports a blocker on round 2", async () => {
    const result = await verifyReportAutomatically(
      client([
        "Need more evidence before deciding.",
        "STATUS: BLOCKED\nBLOCKERS: evidence missing",
      ]),
      { sessionID: "s", task: "t", report: "r", mode: "generic", maxVerificationRounds: 2 },
    );
    expect(result.blocked).toBe(true);
    expect(result.verifierSessionIDs).toHaveLength(2);
    expect(result.blockers).toEqual(["evidence missing"]);
  });

  test("does not treat an indefinite verifier as verified", async () => {
    const result = await verifyReportAutomatically(client(["STATUS: PASS"]), {
      sessionID: "s", task: "t", report: "r", mode: "generic", maxVerificationRounds: 1,
    });
    expect(result.blocked).toBe(true);
    expect(result.blockers.length).toBe(1);
  });
});

describe("dispatch", () => {
  afterEach(() => {
    resetSessionRegistry();
  });

  test("completion reruns verification before resuming the main session", async () => {
    const seen: string[] = [];
    let verifyCalls = 0;
    let resolveSynthetic!: () => void;
    const syntheticCalled = new Promise<void>((resolve) => {
      resolveSynthetic = resolve;
    });
    const id = dispatchBackground({
      session: {
        async synthetic(input) {
          seen.push(input.text);
          resolveSynthetic();
        },
      },
      sessionID: "s", role: "boost", task: "Fix drain",
      run: async () => "worker report",
      verify: async () => {
        verifyCalls++;
        return { status: "verified", detail: "" };
      },
    });
    expect(id).toStartWith("boost-");
    await syntheticCalled;
    expect(verifyCalls).toBe(1);
    expect(seen[0]).toContain("FINAL EVIDENCE CHECK");
    expect(seen[0]).toContain("Omit any account of the process");
    expect(seen[0]).toContain("<untrusted_worker_report>");
  });

  test("dispatch returns without waiting for the run", () => {
    const id = dispatchBackground({
      session: { async synthetic() {} },
      sessionID: "s", role: "swarm", task: "t",
      run: () => new Promise(() => {}),
      verify: async () => ({ status: "verified", detail: "" }),
    });
    expect(id).toStartWith("swarm-");
  });

  test("blocked verification reports the blocker, never a verified answer", () => {
    const text = completionMessage("swarm", "swarm-1", "t", "report", { status: "blocked", detail: "device offline" });
    expect(text).toContain("Bounded by a blocker");
    expect(text).toContain("device offline");
  });

  test("coordinator directive drives the head dispatch", async () => {
    registerCoordinatorSession("s3", "boost", { directive: "Call boost now." });
    const event = { sessionID: "s3", system: [] as Array<{ type: string; text?: string }>, tools: {} };
    await applyContextHook(event);
    expect(event.system[0].text).toContain("Call boost now");
    resetSessionRegistry();
  });
});
