import { Plugin } from "@opencode/plugin/tui";
import type { SlotMap } from "@opencode/plugin/tui/context";
import type { BoxRenderable } from "@opentui/core";
import { jsx } from "@opentui/solid/jsx-runtime";
import { createComponent, createMemo, createSignal, For, onMount } from "solid-js";

type Context = Plugin.Context;
type Sessions = Context["data"]["session"];
type Session = NonNullable<ReturnType<Sessions["get"]>>;
type Message = ReturnType<Sessions["message"]["list"]>[number];
type Part = Extract<Message, { type: "assistant" }>["content"][number];

const BOOST_WORKER = /^(?:Boost (?:Deep(?:Coder|Investigator) (?:L0|(?:Improvement|Fix) #\d+)|Orchestrator Verify #\d+|Final Verifier(?: Recheck #\d+)?)|Teamwork .+|Swarm .+|Orchestra Verifier.*)$/;
const MAX_WORKERS = 6;
const graphemes = new Intl.Segmenter();

function stringWidth(text: string): number {
  const bunAny = (globalThis as { Bun?: { stringWidth?: (s: string) => number } }).Bun;
  if (typeof bunAny?.stringWidth === "function") return bunAny.stringWidth(text);
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += segment.length === 1 ? 1 : 2;
  return width;
}

function fit(text: string, width: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (stringWidth(line) <= width) return line;
  if (width <= 3) return ".".repeat(Math.max(0, width));

  let prefix = "";
  let remaining = width - 3;
  for (const { segment } of graphemes.segment(line)) {
    remaining -= stringWidth(segment);
    if (remaining < 0) break;
    prefix += segment;
  }
  return `${prefix.trimEnd()}...`;
}

function visibleWorkers(sessions: Sessions, parentID: string, clearedAt: number): string[] {
  const workers = [...new Set(sessions.family(parentID))]
    .map((id) => sessions.get(id))
    .filter((session): session is Session =>
      (session?.parentID === parentID || session?.parentID === undefined) &&
      BOOST_WORKER.test(session?.title ?? ""))
    .sort((a, b) => b.time.updated - a.time.updated);
  const running = workers.filter((session) => sessions.status(session.id) === "running");
  const idle = workers.filter((session) => sessions.status(session.id) === "idle" &&
    (!session.outcome || session.time.updated > clearedAt));
  return [...running, ...idle.slice(0, Math.max(0, MAX_WORKERS - running.length))].map((session) => session.id);
}

function workerRow(ctx: Context, id: string, width: () => number) {
  const sessions = ctx.data.session;
  onMount(() => { if (typeof sessions.message.sync === "function") void sessions.message.sync(id).catch(() => {}); });

  const worker = createMemo(() => {
    const session = sessions.get(id);
    let assistant: Extract<Message, { type: "assistant" }> | undefined;
    const messages = sessions.message.list(id);
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.type === "user") break;
      if (message.type === "assistant") {
        assistant = message;
        break;
      }
    }
    const running = sessions.status(id) === "running";
    let tool: Extract<Part, { type: "tool" }> | undefined;
    if (running && assistant && !assistant.time.completed) {
      for (let i = assistant.content.length - 1; i >= 0; i--) {
        const part = assistant.content[i];
        if (part.type === "tool" && (part.state.status === "running" || part.state.status === "streaming")) {
          tool = part;
          break;
        }
      }
    }
    const model = assistant?.model ?? session?.model;
    const outcome = session?.outcome;
    const waitingForPermission = running && Boolean(sessions.permission.list(id)?.length);
    const responding = running && Boolean(assistant?.time.firstToken && !assistant.time.completed);
    const activity = waitingForPermission ? "Waiting for approval"
      : running && tool ? `Running: ${tool.name}`
      : responding ? "Responding"
      : running ? "Waiting for model"
      : outcome === "failed" ? "Failed"
      : outcome === "interrupted" ? "Interrupted"
      : "Waiting to start";
    return {
      name: (session?.title ?? "").replace(/^Boost (?:Orchestrator )?/, ""),
      model: model?.id.split("/").at(-1) || "Unknown model",
      activity,
      color: waitingForPermission ? ctx.theme.text.feedback.warning.base
        : running && (tool || responding) ? ctx.theme.hue.interactive[200]
        : outcome === "failed" ? ctx.theme.text.feedback.error.base
        : ctx.theme.text.muted,
    };
  });

  const modelWidth = () => Math.min(18, Math.floor(width() * 0.4));
  const nameWidth = () => width() - modelWidth() - 2;
  const completed = () => isCompleted(sessions, id);
  const line = { height: 1, wrapMode: "none" as const, flexShrink: 0 };
  return jsx("box", {
    flexDirection: "column",
    children: [
      jsx("text", {
        ...line,
        get fg() { return ctx.theme.text.base; },
        children: [
          jsx("b", {
            get children() { return fit(worker().name, nameWidth()); },
          }),
          jsx("span", {
            get style() { return { fg: ctx.theme.text.muted }; },
            get children() {
              const name = fit(worker().name, nameWidth());
              const padding = Math.max(0, nameWidth() - stringWidth(name) + 2);
              return `${" ".repeat(padding)}${fit(worker().model, modelWidth())}`;
            },
          }),
        ],
      }),
      () => completed() ? null : jsx("text", {
        ...line,
        get fg() { return worker().color; },
        get children() { return fit(worker().activity, width()); },
      }),
    ],
  });
}

function isCompleted(sessions: Sessions, id: string): boolean {
  return sessions.status(id) === "idle" && sessions.get(id)?.outcome === "succeeded";
}

export default Plugin.define({
  id: "opencode.orchestra.sidebar",
  setup(ctx) {
    const [history, updateHistory] = ctx.storage.store("boost-history", {
      initial: { clearedAt: {} as Record<string, number> },
    });
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "opencode.orchestra.clear-history",
        title: "Clear Orchestra sidebar history",
        group: "Session",
        slash: { name: "boost-clear-history" },
        palette: true,
        enabled: () => ctx.ui.router.current().type === "session",
        async run() {
          const route = ctx.ui.router.current();
          if (route.type !== "session") return;
          const clearedAt = Date.now();
          await updateHistory((draft) => { draft.clearedAt[route.sessionID] = clearedAt; });
        },
      }],
    }));
    return ctx.ui.slot({
      append: "sidebar.content",
      render(input: SlotMap["sidebar.content"]) {
        const workers = createMemo(() => visibleWorkers(
          ctx.data.session, input.sessionID, history.clearedAt[input.sessionID] ?? 0,
        ));
        const completed = createMemo(() => workers().filter((id) => isCompleted(ctx.data.session, id)));
        const current = createMemo(() => workers().filter((id) => !isCompleted(ctx.data.session, id)));
        const [width, setWidth] = createSignal(24);
        const contentWidth = () => Math.max(0, width() - 2);
        return jsx("box", {
          flexDirection: "column",
          ref(box: BoxRenderable) {
            box.onSizeChange = () => setWidth(box.width);
          },
          children: [
            () => workers().length ? jsx("box", {
              paddingLeft: 1,
              get backgroundColor() { return ctx.theme.background.raised.high; },
              children: jsx("text", {
                get fg() { return ctx.theme.hue.interactive[200]; },
                children: jsx("b", { children: "Orchestra" }),
              }),
            }) : null,
            jsx("box", {
              flexDirection: "column",
              paddingX: 1,
              get backgroundColor() { return ctx.theme.background.raised.base; },
              children: [
                jsx("box", {
                  flexDirection: "column",
                  gap: 1,
                  children: createComponent(For, {
                    get each() { return current(); },
                    children: (id: string) => workerRow(ctx, id, contentWidth),
                  }),
                }),
                () => completed().length ? jsx("text", {
                  get marginTop() { return current().length ? 1 : 0; },
                  get fg() { return ctx.theme.text.feedback.success.base; },
                  children: "Completed",
                }) : null,
                createComponent(For, {
                  get each() { return completed(); },
                  children: (id: string) => workerRow(ctx, id, contentWidth),
                }),
              ],
            }),
          ],
        });
      },
    });
  },
});
