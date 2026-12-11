import { afterEach, describe, expect, test } from "bun:test";
import { parseSwarmArgs, parseSwarmSlices } from "../src/parser.js";
import type { BoostSessionClient } from "../src/pipeline.js";
import { runSwarmPipeline } from "../src/swarm.js";
import { resetSessionRegistry } from "../src/session-registry.js";

afterEach(() => {
  resetSessionRegistry();
});

describe("parseSwarmArgs", () => {
  test("parses mode, workers, model, and task", () => {
    const parsed = parseSwarmArgs(
      "--pipeline -w 4 --model=anthropic/claude-sonnet-4 Redesign cache layer",
    );
    expect(parsed.mode).toBe("pipeline");
    expect(parsed.workers).toBe(4);
    expect(parsed.modelOverride).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
    });
    expect(parsed.task).toBe("Redesign cache layer");
  });

  test("defaults to auto mode when no flags are provided", () => {
    const parsed = parseSwarmArgs("Audit all API routes");
    expect(parsed.mode).toBe("auto");
    expect(parsed.workers).toBeUndefined();
    expect(parsed.task).toBe("Audit all API routes");
  });
});

describe("parseSwarmSlices", () => {
  test("parses numbered slices and pads with defaults if too few", () => {
    const slices = parseSwarmSlices("1. Auth flow\n2. Database queries", 3, "Audit backend");
    expect(slices).toHaveLength(3);
    expect(slices[0]).toBe("Auth flow");
    expect(slices[1]).toBe("Database queries");
    expect(slices[2]).toContain("Audit backend");
  });

  test("ignores LLM preamble lines when numbered/bulleted slices are present", () => {
    const slices = parseSwarmSlices(
      "Here are 3 distinct focus slices:\n1. Auth token validation\n2. Database connection pooling\n3. Cache invalidation paths",
      3,
      "Audit backend",
    );
    expect(slices).toEqual([
      "Auth token validation",
      "Database connection pooling",
      "Cache invalidation paths",
    ]);
  });
});

describe("runSwarmPipeline", () => {
  test("fanout mode runs parallel workers + blackboard + synthesizer and inherits model", async () => {
    const models: unknown[] = [];
    const parentModel = { providerID: "neko", id: "deepseek-v4.1-flash-1017" };
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { model: parentModel };
      },
      async create(input) {
        counter++;
        models.push(input.model);
        return { id: `sw-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "sw-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Consolidated Swarm Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Output from ${input.sessionID}` }] }];
      },
      async generate(input) {
        if (input.prompt.includes("Partition")) {
          return { text: "1. Slice A\n2. Slice B\n3. Slice C" };
        }
        return { text: "fanout" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-1",
      task: "Analyze latency bottlenecks",
      workers: 3,
    });

    expect(res.mode).toBe("fanout");
    expect(res.workerCount).toBe(3);
    expect(res.succeededWorkers).toBe(3);
    expect(res.failedWorkers).toBe(0);
    expect(res.report).toBe("Consolidated Swarm Synthesis");
    expect(res.blackboard).toContain("3/3 succeeded");
    expect(res.childSessionIDs).toHaveLength(4);
    expect(models).toEqual([parentModel, parentModel, parentModel, parentModel]);
  });

  test("pipeline mode runs Stage 1 workers -> Stage 2 critique -> Stage 3 synthesizer", async () => {
    let counter = 0;
    const titles: string[] = [];

    const fakeClient: BoostSessionClient = {
      async create(input) {
        counter++;
        titles.push(input.title ?? "");
        return { id: `pipe-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "pipe-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Stage 2 Critique Report" }] }];
        }
        if (input.sessionID === "pipe-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Stage 2 Sentinel Report" }] }];
        }
        if (input.sessionID === "pipe-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Final Pipeline Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Worker output ${input.sessionID}` }] }];
      },
      async generate(input) {
        if (input.prompt.includes("Partition")) {
          return { text: "1. Design\n2. Security" };
        }
        return { text: "pipeline" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-2",
      task: "Full audit and redesign of auth",
      mode: "pipeline",
      workers: 2,
    });

    expect(res.mode).toBe("pipeline");
    expect(res.report).toBe("Final Pipeline Synthesis");
    expect(res.blackboard).toContain("Stage 2 (Critique / Verification)");
    expect(titles).toContain("Swarm Pipeline Critique");
    expect(titles).toContain("Swarm Pipeline Sentinel");
    expect(res.childSessionIDs).toHaveLength(5);
  });

  test("survives partial worker failure and records it on the blackboard", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `res-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        if (input.sessionID === "res-2") {
          throw new Error("worker-2 timed out");
        }
      },
      async context(input) {
        if (input.sessionID === "res-4") {
          return [{ type: "assistant", content: [{ type: "text", text: "Partial-coverage synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `OK ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "1. A\n2. B\n3. C" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-3",
      task: "Check modules",
      mode: "fanout",
      workers: 3,
    });

    expect(res.succeededWorkers).toBe(2);
    expect(res.failedWorkers).toBe(1);
    expect(res.blackboard).toContain("2/3 succeeded");
    expect(res.blackboard).toContain("worker-2 timed out");
    expect(res.report).toBe("Partial-coverage synthesis");
  });

  test("throws when all swarm workers fail", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `fail-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        throw new Error(`${input.sessionID} boom`);
      },
      async context() {
        return [];
      },
      async generate() {
        return { text: "1. Slice one\n2. Slice two" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-sw-fail",
        task: "Check modules",
        mode: "fanout",
        workers: 2,
      }),
    ).rejects.toThrow("All 2 Swarm Workers failed");
  });

  test("throws aborted error when cancelled mid-flight during workers", async () => {
    const controller = new AbortController();
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async create() {
        counter++;
        return { id: `ab-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {
        controller.abort();
      },
      async context() {
        return [{ type: "assistant", content: [{ type: "text", text: "ok" }] }];
      },
      async generate() {
        return { text: "1. Slice one\n2. Slice two" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-sw-abort",
        task: "Check modules",
        mode: "fanout",
        workers: 2,
        signal: controller.signal,
      }),
    ).rejects.toThrow("Swarm pipeline aborted.");
  });

  test("parses --worktree, seeds shared board, and provisions + cleans up per-worker worktrees", async () => {
    const parsed = parseSwarmArgs("--fanout --worktree --workers=2 Audit src");
    expect(parsed.useWorktree).toBe(true);
    expect(parsed.workers).toBe(2);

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

    const createdWorktrees: string[] = [];
    const removedWorktrees: string[] = [];
    const createInputs: Array<{ parentID?: string; location?: { directory: string } }> = [];
    let counter = 0;

    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-1", model: { providerID: "neko", id: "deepseek-v4.1-flash-1017" } };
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
        return [{ type: "assistant", content: [{ type: "text", text: "Worker finding" }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-wt",
      task: "Audit src",
      mode: "fanout",
      workers: 2,
      useWorktree: true,
      storage: fakeStorage,
      worktree: {
        async create(input) {
          const dir = `/tmp/wt/${input.name}`;
          createdWorktrees.push(dir);
          return { directory: dir };
        },
        async remove(input) {
          removedWorktrees.push(input.directory);
        },
      },
    });

    expect(res.worktreesUsed).toBe(2);
    expect(res.boardPostsCount).toBe(1);
    expect(createdWorktrees).toHaveLength(2);
    // Successful runs preserve worktrees for review/merge instead of force-deleting edits
    expect(removedWorktrees).toEqual([]);
    expect(res.report).toContain("Preserved Worker Worktrees");
    expect(res.report).toContain(createdWorktrees[0]);
    // Worker sessions use worktree location (omitting parentID); Synthesizer uses parentID
    expect(createInputs[0].location?.directory).toBe(createdWorktrees[0]);
    expect(createInputs[0].parentID).toBeUndefined();
    expect(createInputs[1].location?.directory).toBe(createdWorktrees[1]);
    expect(createInputs[2].parentID).toBe("parent-sw-wt");
  });

  test("cleans up provisioned worktrees if aborted during provisioning and surfaces fallback on blackboard", async () => {
    const controller = new AbortController();
    const removed: string[] = [];
    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-abort" };
      },
      async create() {
        return { id: "never-called" };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context() {
        return [];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    await expect(
      runSwarmPipeline(fakeClient, {
        sessionID: "parent-wt-abort",
        task: "Audit src",
        mode: "fanout",
        workers: 2,
        useWorktree: true,
        signal: controller.signal,
        worktree: {
          async create(input) {
            if (input.name?.endsWith("-w1")) {
              controller.abort();
              return { directory: "/tmp/wt/w1" };
            }
            throw new Error("git worktree failed");
          },
          async remove(input) {
            removed.push(input.directory);
          },
        },
      }),
    ).rejects.toThrow("Swarm pipeline aborted.");

    expect(removed).toEqual(["/tmp/wt/w1"]);
  });

  test("pipeline mode degrades gracefully when Stage 2 Critique fails and surfaces worktree fallback", async () => {
    let counter = 0;
    const removed: string[] = [];
    const fakeClient: BoostSessionClient = {
      async get() {
        return { projectID: "proj-deg" };
      },
      async create() {
        counter++;
        return { id: `deg-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait(input) {
        if (input.sessionID === "deg-3" || input.sessionID === "deg-4") {
          throw new Error("critique worker crashed");
        }
      },
      async context(input) {
        if (input.sessionID === "deg-5") {
          return [{ type: "assistant", content: [{ type: "text", text: "Degraded Pipeline Synthesis" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `OK ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-sw-deg",
      task: "Audit src",
      mode: "pipeline",
      workers: 2,
      useWorktree: true,
      worktree: {
        async create(input) {
          if (input.name?.endsWith("-w2")) {
            throw new Error("worktree limit reached");
          }
          return { directory: `/tmp/wt/${input.name}` };
        },
        async remove(input) {
          removed.push(input.directory);
        },
      },
    });

    expect(res.report).toContain("Degraded Pipeline Synthesis");
    expect(res.report).toContain("Preserved Worker Worktrees");
    expect(res.blackboard).toContain("Failed (continuing to Synthesizer):");
    expect(res.blackboard).toContain("critique worker crashed");
    expect(res.blackboard).toContain("_(shared workspace fallback)_");
    expect(removed).toHaveLength(0);
  });

  test("records shared workspace fallback on blackboard when --worktree is set but projectID is unavailable", async () => {
    let counter = 0;
    const fakeClient: BoostSessionClient = {
      async get() {
        return {};
      },
      async create() {
        counter++;
        return { id: `nopid-${counter}` };
      },
      async prompt() {
        return {};
      },
      async wait() {},
      async context(input) {
        if (input.sessionID === "nopid-3") {
          return [{ type: "assistant", content: [{ type: "text", text: "Synthesis OK" }] }];
        }
        return [{ type: "assistant", content: [{ type: "text", text: `Done ${input.sessionID}` }] }];
      },
      async generate() {
        return { text: "1. Slice A\n2. Slice B" };
      },
    };

    const res = await runSwarmPipeline(fakeClient, {
      sessionID: "parent-no-pid",
      task: "Refactor module",
      mode: "fanout",
      workers: 2,
      useWorktree: true,
    });

    expect(res.worktreesUsed).toBe(0);
    expect(res.blackboard).toContain("_(shared workspace fallback)_");
  });
});
