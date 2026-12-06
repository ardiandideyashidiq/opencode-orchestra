import { describe, expect, test } from "bun:test";
import { checkPeerWait, parseMentions, postToBoard, type PluginStorage } from "../src/board.js";
import { extractConversationContext } from "../src/context.js";
import { completionMessage, createRunRegistry } from "../src/dispatch.js";
import { parseBoostArgs, parseTeamworkClassifierDecision } from "../src/parser.js";
import { isReadOnlyBlockedTool } from "../src/session-registry.js";
import { createSwarmControlPlane } from "../src/swarm-control.js";
import { parseVerificationOutput } from "../src/verify.js";

function createMemoryStorage(): PluginStorage {
  const map = new Map<string, unknown>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

describe("V2 Contracts", () => {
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
    const parsed = parseVerificationOutput([
      "STATUS: PASS",
      "ANSWER: Fixed the endpoint.",
      "NOTE: Cache header is preserved.",
      "HTTP: 200 OK",
      "CLAIMS: endpoint | verified | curl test",
    ].join("\n"));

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
    expect(isReadOnlyBlockedTool("read_file")).toBe(false);
  });

  test("completionMessage omits untrusted_worker_report on blocked and surfaces verifiedAnswer on verified", () => {
    const blocked = completionMessage("boost", "boost-1", "task", "secret report", {
      status: "blocked",
      detail: "missing credentials",
    });
    expect(blocked).not.toContain("<untrusted_worker_report>");
    expect(blocked).toContain("missing credentials");

    const verified = completionMessage("boost", "boost-2", "task", "raw", {
      status: "verified",
      detail: "",
      verifiedAnswer: "42 is the verified answer.",
    });
    expect(verified).toContain("<verified_answer>");
    expect(verified).toContain("42 is the verified answer.");
  });

  test("RunRegistry tracks progress and cancels active runs", () => {
    const reg = createRunRegistry();
    const controller = new AbortController();
    reg.register({
      runID: "boost-1",
      role: "boost",
      sessionID: "s1",
      task: "test",
      status: "running",
      progress: "started",
      startedAt: Date.now(),
      updatedAt: Date.now(),
      controller,
    });
    reg.updateProgress("boost-1", "phase 2");
    expect(reg.get("boost-1")?.progress).toBe("phase 2");
    expect(reg.cancel("boost-1")).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(reg.get("boost-1")?.status).toBe("cancelled");
  });

  test("SwarmControlPlane spawns workers and wakes waiting workers on @mention", async () => {
    const storage = createMemoryStorage();
    const synthetics: Array<{ sessionID: string; text: string; resume?: boolean }> = [];
    let counter = 0;
    const control = createSwarmControlPlane(
      {
        async create() {
          return { id: `child-${++counter}` };
        },
        async prompt() {},
        async wait() {},
        async context() {
          return [];
        },
        async generate() {
          return { text: "" };
        },
        async synthetic(input) {
          synthetics.push(input);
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
    // Wait a tick for initial turn to park in waiting state
    await new Promise((r) => setTimeout(r, 10));
    expect((await control.status("b-reactive")).members[0]?.status).toBe("waiting");

    const post = await postToBoard(storage, "b-reactive", {
      author: "frontend",
      message: "@backend can you check token expiry?",
    });
    const woken = await control.notifyMentions("b-reactive", post);
    expect(woken).toEqual(["backend"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(synthetics.some((s) => s.sessionID === member.sessionID && s.resume === true)).toBe(true);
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
});
