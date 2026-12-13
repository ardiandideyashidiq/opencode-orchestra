import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { render } from "@opentui/solid";
import type { Plugin } from "@opencode/plugin/tui";
import type { SlotClaim } from "@opencode/plugin/tui/context";
import sidebar from "../src/tui.js";

test("Boost sidebar scopes workers and distinguishes live tools from waiting", async () => {
  const sessions = {
    working: { id: "working", parentID: "root", title: "Boost DeepCoder L0" },
    waiting: { id: "waiting", parentID: "root", title: "Boost Orchestrator Verify #1" },
    finished: { id: "finished", parentID: "root", title: "Boost Final Verifier", outcome: "succeeded" },
    unrelated: { id: "unrelated", parentID: "root", title: "Explore agent" },
    elsewhere: { id: "elsewhere", parentID: "other", title: "Boost DeepCoder Fix #3" },
    worktreeWorker: { id: "worktreeWorker", title: "Swarm Worker (alpha)" },
  };
  let claim!: SlotClaim<"sidebar.content">;
  let clearHistory!: () => Promise<void>;
  const history = { clearedAt: {} as Record<string, number> };
  await sidebar.setup({
    theme: {
      text: { base: "#ffffff", muted: "#999999", feedback: { success: { base: "#00ff00" } } },
      background: { raised: { base: "#181e24", high: "#24323e" } },
      hue: { interactive: { 200: "#00ffff" } },
    },
    data: {
      session: {
        family: () => [...Object.keys(sessions), "working"],
        get: (id: keyof typeof sessions) => ({
          ...sessions[id],
          time: { updated: 1 },
          model: { id: "example/gpt-6" },
        }),
        status: (id: string) => id === "working" ? "running" : "idle",
        permission: { list: () => [] },
        message: {
          list: (id: string) => id === "working" ? [{
            type: "assistant",
            time: {},
            content: [{ type: "tool", name: "shell", state: { status: "running" } }],
          }] : [],
          sync: async () => {},
        },
      },
    },
    storage: { store: () => [history, async (update: (draft: typeof history) => void) => update(history)] },
    keymap: { layer: (layer: () => { commands: Array<{ run: typeof clearHistory }> }) => {
      clearHistory = layer().commands[0].run;
    } },
    ui: {
      slot: (value: typeof claim) => { claim = value; return () => {}; },
      router: { current: () => ({ type: "session", sessionID: "root" }) },
    },
  } as unknown as Plugin.Context);

  await using screen = await createTestRenderer({ width: 30, height: 12 });
  await render(() => claim.render({ sessionID: "root" }), screen.renderer);
  await screen.flush();
  const frame = screen.captureCharFrame();
  expect(frame.match(/DeepCoder L0/g)).toHaveLength(1);
  expect(frame).toContain("Running: shell");
  expect(frame).toContain("Verify #1");
  expect(frame).toContain("Waiting to start");
  expect(frame).toContain("Completed");
  expect(frame).not.toContain("Done");
  expect(frame).not.toContain("Explore");
  expect(frame).not.toContain("Fix #3");
  expect(frame).toContain("Swarm Wor...");

  const spans = screen.captureSpans().lines.flatMap((line) => line.spans);
  const running = spans.find((span) => span.text.includes("Running:"));
  const waiting = spans.find((span) => span.text.includes("Waiting to start"));
  expect(running?.fg.buffer).not.toEqual(waiting?.fg.buffer);
  expect(spans.find((span) => span.text.includes("Orchestra"))?.bg.buffer)
    .not.toEqual(spans.find((span) => span.text.includes("Completed"))?.bg.buffer);

  await clearHistory();
  expect(history.clearedAt.root).toBeGreaterThan(1);
  expect(history.clearedAt.other).toBeUndefined();
  await using cleared = await createTestRenderer({ width: 30, height: 12 });
  await render(() => claim.render({ sessionID: "root" }), cleared.renderer);
  await cleared.flush();
  expect(cleared.captureCharFrame()).not.toContain("Completed");
  expect(cleared.captureCharFrame()).toContain("Running: shell");
});
