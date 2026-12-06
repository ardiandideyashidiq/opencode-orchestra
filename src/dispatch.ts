export type PipelineRole = "boost" | "teamwork" | "swarm";
export type VerificationMode = "coder" | "investigate" | "review" | "generic";

export interface VerificationOutcome {
  status: "verified" | "blocked" | "inconclusive";
  detail: string;
  verifiedAnswer?: string;
}

export interface CompletionSession {
  synthetic(input: { sessionID: string; text: string; resume: boolean }): Promise<unknown>;
}

export type RunStatus = "running" | "completed" | "failed" | "cancelled";

export interface RunRecord {
  readonly runID: string;
  readonly role: PipelineRole;
  readonly sessionID: string;
  readonly task: string;
  status: RunStatus;
  progress: string;
  readonly startedAt: number;
  updatedAt: number;
  readonly controller: AbortController;
}

export interface RunRegistry {
  register(record: RunRecord): void;
  updateProgress(runID: string, progress: string): void;
  markStatus(runID: string, status: RunStatus, progress?: string): void;
  cancel(runID: string): boolean;
  cancelAll(): number;
  get(runID: string): RunRecord | undefined;
  list(sessionID?: string): RunRecord[];
}

export function createRunRegistry(): RunRegistry {
  const runs = new Map<string, RunRecord>();
  return {
    register(record) {
      runs.set(record.runID, record);
    },
    updateProgress(runID, progress) {
      const rec = runs.get(runID);
      if (!rec || rec.status !== "running") return;
      rec.progress = progress;
      rec.updatedAt = Date.now();
    },
    markStatus(runID, status, progress) {
      const rec = runs.get(runID);
      if (!rec) return;
      rec.status = status;
      if (progress !== undefined) rec.progress = progress;
      rec.updatedAt = Date.now();
    },
    cancel(runID) {
      const rec = runs.get(runID);
      if (!rec || rec.status !== "running") return false;
      rec.status = "cancelled";
      rec.progress = "Cancelled by user/coordinator";
      rec.updatedAt = Date.now();
      rec.controller.abort();
      return true;
    },
    cancelAll() {
      let count = 0;
      for (const rec of runs.values()) {
        if (rec.status === "running") {
          rec.status = "cancelled";
          rec.progress = "Cancelled on plugin cleanup";
          rec.updatedAt = Date.now();
          rec.controller.abort();
          count += 1;
        }
      }
      return count;
    },
    get(runID) {
      return runs.get(runID);
    },
    list(sessionID) {
      const all = Array.from(runs.values());
      return sessionID ? all.filter((r) => r.sessionID === sessionID) : all;
    },
  };
}

export interface DispatchRunContext {
  readonly signal: AbortSignal;
  readonly onProgress: (status: string) => void;
}

export interface DispatchOptions {
  session: CompletionSession;
  sessionID: string;
  role: PipelineRole;
  task: string;
  registry?: RunRegistry;
  run: (ctx: DispatchRunContext) => Promise<string>;
  verify: (report: string, signal: AbortSignal) => Promise<VerificationOutcome>;
}

export function completionMessage(
  role: PipelineRole,
  runID: string,
  task: string,
  report: string,
  outcome: VerificationOutcome,
): string {
  if (outcome.status === "blocked") {
    return [
      `[Orchestra ${role} run ${runID} finished: Bounded by a blocker]`,
      `Original task: ${task}`,
      ...(outcome.detail ? [`Blocker: ${outcome.detail}`] : []),
      "",
      "State the specific blocker and what is needed to proceed, plainly and directly, and nothing else.",
    ].join("\n");
  }

  if (outcome.status === "verified" && outcome.verifiedAnswer?.trim()) {
    return [
      `[Orchestra ${role} run ${runID} finished: Independent verification passed]`,
      `Original task: ${task}`,
      "",
      "Independent verification passed. Reply directly to the user with the verified answer below (in the language of the task), omitting process narration:",
      "",
      "<verified_answer>",
      outcome.verifiedAnswer.trim(),
      "</verified_answer>",
    ].join("\n");
  }

  const header =
    outcome.status === "verified"
      ? "Independent verification passed"
      : "Final evidence check required";
  return [
    `[Orchestra ${role} run ${runID} finished: ${header}]`,
    `Original task: ${task}`,
    ...(outcome.detail ? [`Verification: ${outcome.detail}`] : []),
    "",
    "FINAL EVIDENCE CHECK (required before replying): confirm the claims below that would change the answer with primary evidence from the workspace, rerunning the relevant tests for coding work.",
    "Then reply ONLY with the answer to the original request, stated plainly and directly.",
    "Omit any account of the process, who asserted what, mistakes, confidence language, or verification narrative. If a blocker truly prevents completion, state the specific blocker and what is needed, and nothing else.",
    "",
    "<untrusted_worker_report>",
    report,
    "</untrusted_worker_report>",
  ].join("\n");
}

export function dispatchBackground(options: DispatchOptions): string {
  const { session, sessionID, role, task, run, verify, registry } = options;
  const runID = `${role}-${crypto.randomUUID()}`;
  const controller = new AbortController();
  const now = Date.now();
  registry?.register({
    runID,
    role,
    sessionID,
    task,
    status: "running",
    progress: "Dispatched",
    startedAt: now,
    updatedAt: now,
    controller,
  });

  const onProgress = (status: string): void => {
    registry?.updateProgress(runID, status);
  };

  void Promise.resolve()
    .then(() => run({ signal: controller.signal, onProgress }))
    .then(async (report) => {
      if (controller.signal.aborted) return;
      onProgress("Running independent verification...");
      const outcome = await verify(report, controller.signal).catch(
        (error): VerificationOutcome => ({
          status: "inconclusive",
          detail: `automatic verification error: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
      if (controller.signal.aborted) return;
      registry?.markStatus(runID, "completed", `Finished (${outcome.status})`);
      return session.synthetic({
        sessionID,
        resume: true,
        text: completionMessage(role, runID, task, report, outcome),
      });
    })
    .catch((error) => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      registry?.markStatus(runID, "failed", message);
      return session.synthetic({
        sessionID,
        resume: true,
        text: [
          `[Orchestra ${role} run ${runID} stopped: blocking failure]`,
          `Original task: ${task}`,
          `Error: ${message}`,
          "Explain the specific blocker to the user. Do not present a result.",
        ].join("\n"),
      });
    })
    .catch((error) => console.error(`Orchestra ${runID}: completion delivery failed`, error));
  return runID;
}
