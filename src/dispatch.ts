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

export interface DispatchOptions {
  session: CompletionSession;
  sessionID: string;
  role: PipelineRole;
  task: string;
  extra?: string[];
  run: () => Promise<string>;
  verify: (report: string) => Promise<VerificationOutcome>;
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
  const { session, sessionID, role, task, run, verify } = options;
  const runID = `${role}-${crypto.randomUUID()}`;
  void Promise.resolve()
    .then(run)
    .then(async (report) => {
      const outcome = await verify(report).catch(
        (error): VerificationOutcome => ({
          status: "inconclusive",
          detail: `automatic verification error: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
      return session.synthetic({
        sessionID,
        resume: true,
        text: completionMessage(role, runID, task, report, outcome),
      });
    })
    .catch((error) =>
      session.synthetic({
        sessionID,
        resume: true,
        text: [
          `[Orchestra ${role} run ${runID} stopped: blocking failure]`,
          `Original task: ${task}`,
          `Error: ${error instanceof Error ? error.message : String(error)}`,
          "Explain the specific blocker to the user. Do not present a result.",
        ].join("\n"),
      }),
    )
    .catch((error) => console.error(`Orchestra ${runID}: completion delivery failed`, error));
  return runID;
}
