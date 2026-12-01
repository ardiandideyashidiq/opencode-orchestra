import { saveTeamworkState, type PluginStorage } from "./board.js";
import {
  heuristicClassifyTeamwork,
  parseTeamworkClassifierDecision,
  parseVerificationDecision,
  type ModelRef,
  type ResolvedTeamworkMode,
  type TeamworkMode,
} from "./parser.js";
import {
  runIsolatedWorker,
  throwIfAborted,
  type BoostSessionClient,
} from "./pipeline.js";

export interface TeamworkPipelineOptions {
  sessionID: string;
  task: string;
  mode?: TeamworkMode;
  maxQaRounds?: number;
  workers?: number;
  scopingContext?: string;
  storage?: PluginStorage;
  modelOverride?: ModelRef;
  onProgress?: (status: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface TeamworkPipelineResult {
  runId: string;
  mode: ResolvedTeamworkMode;
  qaRoundsExecuted: number;
  childSessionIDs: string[];
  report: string;
  gateVerdict: "PASS" | "FAIL" | "N/A";
  gateSummary: string;
}

export function buildTeamworkClassifyPrompt(task: string): string {
  return [
    "Classify the following software engineering task into exactly one Teamwork mode:",
    "- `swe`: implementing features, fixing bugs, refactoring, or modifying code with QA/review gates.",
    "- `review`: pure code/document/architecture review or audit WITHOUT modifying source files.",
    "- `colosseum`: comparing competing designs, approaches, or architectures with a Judge.",
    "",
    "Reply with ONLY one word: `swe`, `review`, or `colosseum`.",
    "",
    `<task>\n${task}\n</task>`,
  ].join("\n");
}

export function buildTeamworkImplementerPrompt(task: string): string {
  return `You are a Teamwork agent with role: **implementer**.
- **implementer**: Code modification — implement changes cleanly and verify correctness.

<original_task>
${task}
</original_task>

## Rules
1. Read <original_task> verbatim and explore the relevant files before editing.
2. Implement the change following the repository's existing conventions.
3. Run the actual build and test suite — never claim verification you did not execute.
4. Do NOT weaken, skip, or delete existing tests to make your change pass.
5. Report ONCE at the very end with an explicit Verification Record separating tested from untested claims.

## Required Handoff Format
- **Changes Made**: files touched and substance of each change
- **Verification Record**: exact commands run + observed pass/fail output, plus unverified aspects
- **Known Risks / Open Questions**: anything the Reviewer and Critic should inspect closely`;
}

export function buildTeamworkReviewerPrompt(
  task: string,
  implementerReport: string,
): string {
  return `You are a Teamwork agent with role: **reviewer** (Gate Reviewer).
- **reviewer**: Objective review — assess work quality, verify claims against the actual workspace, and issue a verdict.

<original_task>
${task}
</original_task>

<implementer_handoff>
${implementerReport}
</implementer_handoff>

## Rules
1. Do NOT modify source files.
2. Independently verify the workspace (inspect modified files, diffs, and test results).
3. Check every requirement in <original_task>. Do NOT approve work that cheats, skips tests, or leaves fatal defects.
4. Start your response with:
   - \`VERDICT: PASS\` if all requirements are met and verified, OR
   - \`VERDICT: FAIL\` if defects or unverified critical gaps remain.
5. Follow the verdict with concrete, evidence-backed findings (file paths, symbols, commands).`;
}

export function buildTeamworkCriticPrompt(
  task: string,
  subjectReport: string,
): string {
  return `You are a Teamwork agent with role: **critic**.
- **critic**: Adversarial challenge — stress-test assumptions, find failure modes, edge cases, and propose counter-examples.

<original_task>
${task}
</original_task>

<subject_report>
${subjectReport}
</subject_report>

## Rules
1. Do NOT modify source files.
2. Treat <subject_report> as an unverified hypothesis. Probe boundary values, null/empty inputs, error paths, concurrency, and subtle regressions.
3. Only report concrete, reproducible, or code-evidenced failure modes — cite exact files/lines or counter-examples.
4. Start your response with:
   - \`VERDICT: PASS\` if no material defects or counter-examples were found, OR
   - \`VERDICT: FAIL\` if you found concrete defects that must be fixed.`;
}

export function buildTeamworkQaPrompt(
  task: string,
  implementerReport: string,
  reviewerReport: string,
  criticReport: string,
  round: number,
): string {
  return `You are a Teamwork agent with role: **qa** (QA Fix Round #${round}).
- **qa**: Quality assurance — fix defects only, no unrelated feature work.

<original_task>
${task}
</original_task>

<implementer_handoff>
${implementerReport}
</implementer_handoff>

<reviewer_findings>
${reviewerReport}
</reviewer_findings>

<critic_findings>
${criticReport}
</critic_findings>

## Rules
1. Fix every valid defect identified by the Reviewer and Critic with minimal, clean diffs.
2. Add or strengthen tests covering each defect you fixed.
3. Run the full relevant test suite and report exact commands and results.
4. Provide a concise QA Handoff summarizing defects fixed and Verification Record.`;
}

export function buildTeamworkReviewTrackPrompt(
  task: string,
  role: "reviewer" | "critic",
): string {
  const roleDesc =
    role === "reviewer"
      ? "Objective review: assess completeness, correctness, clarity, and verify all claims against the codebase/document."
      : "Adversarial challenge: stress-test assumptions, identify failure modes, security/robustness risks, and propose counter-examples.";

  return `You are a Teamwork agent with role: **${role}** (Document / Codebase Review Track).
- **${role}**: ${roleDesc}

<original_task>
${task}
</original_task>

## Rules
1. Do NOT modify repository source files.
2. Cite exact file paths, line numbers, symbols, and concrete evidence for every finding.
3. Organize findings by severity (Critical, Major, Minor) and clearly separate facts from inferences.`;
}

export function buildTeamworkSynthesizerPrompt(
  task: string,
  reviewerReport: string,
  criticReport: string,
): string {
  return `You are the Teamwork **Track Synthesizer** (Document / Codebase Review Variant).
Aggregate the independent Reviewer and Critic reports into an authoritative Executive Summary + consolidated technical review.

<original_task>
${task}
</original_task>

<reviewer_report>
${reviewerReport}
</reviewer_report>

<critic_report>
${criticReport}
</critic_report>

## Instructions
1. Deduplicate overlapping findings and resolve any disagreements using evidence.
2. Lead with a concise **Executive Summary** and overall assessment.
3. Present prioritized, actionable findings (Critical -> Major -> Minor) with exact file/line citations.`;
}

export function buildTeamworkColosseumWorkerPrompt(
  task: string,
  contenderIndex: number,
  totalContenders: number,
): string {
  const angleHints = [
    "Favor simplicity, minimal diff, and idiomatic maintainability.",
    "Favor robustness, extensibility, edge-case resilience, and performance.",
    "Favor an unconventional or alternative architecture that avoids hidden coupling.",
    "Favor strict type safety, testability, and zero-regression guarantees.",
    "Favor operational clarity, observability, and clean failure recovery.",
  ];
  const angle = angleHints[(contenderIndex - 1) % angleHints.length];

  return `You are **Contender #${contenderIndex} of ${totalContenders}** in a Teamwork Colosseum evaluation.
Design and justify the strongest possible solution to the task below.

<original_task>
${task}
</original_task>

## Design Lens
${angle}

## Rules
1. Do NOT modify repository source files; inspect the workspace to ground your proposal in real code.
2. Provide a concrete, implementable proposal with exact files/APIs, trade-offs, risks, and a verification plan.`;
}

export function buildTeamworkJudgePrompt(
  task: string,
  proposals: readonly { label: string; report: string }[],
): string {
  const formatted = proposals
    .map((p) => `<proposal name="${p.label}">\n${p.report}\n</proposal>`)
    .join("\n\n");

  return `You are the **Teamwork Colosseum Judge**.
Evaluate the competing proposals below against <original_task> and select the winning approach (or synthesize a superior hybrid).

<original_task>
${task}
</original_task>

${formatted}

## Instructions
1. Score each contender on: Correctness, Simplicity, Edge-Case Safety, and Fit with the existing codebase.
2. Declare a clear winner (or hybrid) and explain why the rejected trade-offs lost.
3. Provide a concrete, actionable implementation blueprint for the winning approach.`;
}

async function resolveTeamworkMode(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  requestedMode: TeamworkMode,
): Promise<ResolvedTeamworkMode> {
  if (
    requestedMode === "swe" ||
    requestedMode === "review" ||
    requestedMode === "colosseum"
  ) {
    return requestedMode;
  }

  try {
    const res = await sessionClient.generate({
      sessionID,
      prompt: buildTeamworkClassifyPrompt(task),
    });
    return parseTeamworkClassifierDecision(res.text, task);
  } catch {
    return heuristicClassifyTeamwork(task);
  }
}

export async function runTeamworkPipeline(
  sessionClient: BoostSessionClient,
  options: TeamworkPipelineOptions,
): Promise<TeamworkPipelineResult> {
  const {
    sessionID,
    task: rawTask,
    mode: requestedMode = "auto",
    maxQaRounds = 1,
    workers = 2,
    scopingContext,
    storage,
    modelOverride,
    onProgress,
    signal,
  } = options;

  const task = scopingContext?.trim()
    ? `${rawTask}\n\n<scoping_context>\n${scopingContext.trim()}\n</scoping_context>`
    : rawTask;
  const runId = `tw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  const persist = async (
    mode: string,
    status: "running" | "completed" | "failed",
    milestones: Array<{ name: string; status: "pending" | "in_progress" | "done" | "failed"; summary?: string }>,
  ) => {
    if (!storage) return;
    try {
      await saveTeamworkState(storage, runId, {
        runId,
        mode,
        task: rawTask,
        status,
        milestones,
        updatedAt: Date.now(),
      });
    } catch {
      // Non-fatal persistence error
    }
  };

  const clampedMaxQaRounds = Math.max(0, Math.min(3, Math.floor(maxQaRounds)));
  const childSessionIDs: string[] = [];

  throwIfAborted(signal, "Teamwork pipeline");
  await onProgress?.("Teamwork Phase 1: Selecting workflow track...");
  const mode = await resolveTeamworkMode(
    sessionClient,
    sessionID,
    rawTask,
    requestedMode,
  );
  throwIfAborted(signal, "Teamwork pipeline");
  await persist(mode, "running", [{ name: "track_selected", status: "done" }]);

  try {
    if (mode === "review") {
      await onProgress?.(
        "Teamwork Review Track: Dispatching parallel Reviewer & Critic...",
      );
      const [reviewerSettled, criticSettled] = await Promise.allSettled([
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Reviewer",
          buildTeamworkReviewTrackPrompt(task, "reviewer"),
          modelOverride,
          signal,
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Critic",
          buildTeamworkReviewTrackPrompt(task, "critic"),
          modelOverride,
          signal,
        ),
      ]);
      throwIfAborted(signal, "Teamwork pipeline");

      if (
        reviewerSettled.status === "rejected" &&
        criticSettled.status === "rejected"
      ) {
        const revErr =
          reviewerSettled.reason instanceof Error
            ? reviewerSettled.reason.message
            : String(reviewerSettled.reason);
        const critErr =
          criticSettled.reason instanceof Error
            ? criticSettled.reason.message
            : String(criticSettled.reason);
        throw new Error(
          `Both Teamwork Review Track workers failed: Reviewer: ${revErr}; Critic: ${critErr}`,
        );
      }

      if (reviewerSettled.status === "fulfilled") {
        childSessionIDs.push(reviewerSettled.value.sessionID);
      }
      if (criticSettled.status === "fulfilled") {
        childSessionIDs.push(criticSettled.value.sessionID);
      }

      const reviewerText =
        reviewerSettled.status === "fulfilled"
          ? reviewerSettled.value.text
          : `[Reviewer failed: ${reviewerSettled.reason instanceof Error ? reviewerSettled.reason.message : String(reviewerSettled.reason)}]`;
      const criticText =
        criticSettled.status === "fulfilled"
          ? criticSettled.value.text
          : `[Critic failed: ${criticSettled.reason instanceof Error ? criticSettled.reason.message : String(criticSettled.reason)}]`;

      await onProgress?.(
        "Teamwork Review Track: Synthesizing executive summary...",
      );
      const synthRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Track Synthesizer",
        buildTeamworkSynthesizerPrompt(task, reviewerText, criticText),
        modelOverride,
        signal,
      );
      childSessionIDs.push(synthRes.sessionID);

      await persist(mode, "completed", [
        { name: "parallel_review", status: "done" },
        { name: "synthesis", status: "done" },
      ]);

      const partialNote =
        reviewerSettled.status === "rejected"
          ? " (Reviewer failed; synthesized from Critic only)"
          : criticSettled.status === "rejected"
            ? " (Critic failed; synthesized from Reviewer only)"
            : "";

      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: synthRes.text,
        gateVerdict: "N/A",
        gateSummary: `Review track completed with parallel Reviewer + Critic + Track Synthesizer.${partialNote}`,
      };
    }

    if (mode === "colosseum") {
      const contenderCount = Math.max(2, Math.min(5, Math.floor(workers)));
      await onProgress?.(
        `Teamwork Colosseum: Dispatching ${contenderCount} competing contenders in parallel...`,
      );

      const contenderSettled = await Promise.allSettled(
        Array.from({ length: contenderCount }, (_, idx) =>
          runIsolatedWorker(
            sessionClient,
            sessionID,
            `Teamwork Colosseum Contender #${idx + 1}`,
            buildTeamworkColosseumWorkerPrompt(task, idx + 1, contenderCount),
            modelOverride,
            signal,
          ),
        ),
      );
      throwIfAborted(signal, "Teamwork pipeline");

      const proposals: Array<{ label: string; report: string }> = [];
      const failedContenders: string[] = [];

      contenderSettled.forEach((res, idx) => {
        if (res.status === "fulfilled") {
          childSessionIDs.push(res.value.sessionID);
          proposals.push({
            label: `Contender #${idx + 1}`,
            report: res.value.text,
          });
        } else {
          const msg =
            res.reason instanceof Error ? res.reason.message : String(res.reason);
          failedContenders.push(`Contender #${idx + 1}: ${msg}`);
        }
      });

      if (proposals.length === 0) {
        throw new Error(
          `All ${contenderCount} Teamwork Colosseum contenders failed: ${failedContenders.join("; ")}`,
        );
      }

      await onProgress?.("Teamwork Colosseum: Judge evaluating proposals...");
      const judgeRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Colosseum Judge",
        buildTeamworkJudgePrompt(task, proposals),
        modelOverride,
        signal,
      );
      childSessionIDs.push(judgeRes.sessionID);

      await persist(mode, "completed", [
        { name: "contenders", status: "done" },
        { name: "judge", status: "done" },
      ]);

      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: judgeRes.text,
        gateVerdict: "N/A",
        gateSummary: `Colosseum evaluated ${proposals.length}/${contenderCount} independent proposals via Teamwork Judge.${failedContenders.length > 0 ? ` (${failedContenders.length} failed)` : ""}`,
      };
    }

    // Default: SWE Light Track (Implementer -> Parallel Reviewer + Critic Gate -> QA Fix Loop)
    await onProgress?.("Teamwork SWE: Dispatching Implementer...");
    const implRes = await runIsolatedWorker(
      sessionClient,
      sessionID,
      "Teamwork Implementer",
      buildTeamworkImplementerPrompt(task),
      modelOverride,
      signal,
    );
    childSessionIDs.push(implRes.sessionID);

    let currentReport = implRes.text;
    let qaRoundsExecuted = 0;
    let gateVerdict: "PASS" | "FAIL" = "FAIL";
    let gateSummary = "";

    for (let attempt = 0; attempt <= clampedMaxQaRounds; attempt++) {
      await onProgress?.(
        `Teamwork SWE: Running parallel Gate Reviewer & Critic (check #${attempt + 1})...`,
      );

      const [reviewerRes, criticRes] = await Promise.all([
        runIsolatedWorker(
          sessionClient,
          sessionID,
          `Teamwork Gate Reviewer #${attempt + 1}`,
          buildTeamworkReviewerPrompt(task, currentReport),
          modelOverride,
          signal,
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          `Teamwork Critic #${attempt + 1}`,
          buildTeamworkCriticPrompt(task, currentReport),
          modelOverride,
          signal,
        ),
      ]);
      childSessionIDs.push(reviewerRes.sessionID, criticRes.sessionID);

      const revDecision = parseVerificationDecision(reviewerRes.text);
      const critDecision = parseVerificationDecision(criticRes.text);
      gateSummary = [
        `### Gate Reviewer (${revDecision.passed ? "PASS" : "FAIL"})`,
        revDecision.reason,
        "",
        `### Critic (${critDecision.passed ? "PASS" : "FAIL"})`,
        critDecision.reason,
      ].join("\n");

      if (revDecision.passed && critDecision.passed) {
        gateVerdict = "PASS";
        break;
      }

      gateVerdict = "FAIL";
      if (attempt < clampedMaxQaRounds) {
        qaRoundsExecuted++;
        await onProgress?.(
          `Teamwork SWE: Gate found defects; running QA Fix Round #${qaRoundsExecuted}...`,
        );
        const qaRes = await runIsolatedWorker(
          sessionClient,
          sessionID,
          `Teamwork QA #${qaRoundsExecuted}`,
          buildTeamworkQaPrompt(
            task,
            currentReport,
            reviewerRes.text,
            criticRes.text,
            qaRoundsExecuted,
          ),
          modelOverride,
          signal,
        );
        childSessionIDs.push(qaRes.sessionID);
        currentReport = qaRes.text;
      }
    }

    await persist(mode, gateVerdict === "PASS" ? "completed" : "failed", [
      { name: "implementer", status: "done" },
      {
        name: "qa_gate",
        status: gateVerdict === "PASS" ? "done" : "failed",
        summary: `${qaRoundsExecuted} QA round(s)`,
      },
    ]);

    return {
      runId,
      mode,
      qaRoundsExecuted,
      childSessionIDs,
      report: currentReport,
      gateVerdict,
      gateSummary,
    };
  } catch (err) {
    await persist(mode, "failed", [
      {
        name: "execution",
        status: "failed",
        summary: err instanceof Error ? err.message : String(err),
      },
    ]);
    throw err;
  }
}
