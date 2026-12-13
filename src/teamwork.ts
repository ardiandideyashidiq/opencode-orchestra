import { saveTeamworkState, type PluginStorage } from "./board.js";
import {
  extractConversationContext,
  mergeAdditionalContext,
} from "./context.js";
import {
  heuristicClassifyTeamwork,
  parseTeamworkClassifierDecision,
  parseVerificationDecision,
  type ModelRef,
  type ResolvedTeamworkMode,
  type TeamworkMode,
} from "./parser.js";
import {
  raceWithTimeout,
  runIsolatedWorker,
  throwIfAborted,
  type BoostSessionClient,
} from "./pipeline.js";
import { escapePromptTags } from "./prompts.js";

export interface TeamworkPipelineOptions {
  sessionID: string;
  task: string;
  additionalContext?: string;
  mode?: TeamworkMode;
  maxQaRounds?: number;
  workers?: number;
  scopingContext?: string;
  storage?: PluginStorage;
  maxWorkerTurns?: number;
  maxExplorationCalls?: number;
  modelOverride?: ModelRef;
  timeoutMs?: number;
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
    "- `swe_light`: a single implementer pass plus one light reviewer gate (fast, low-risk changes).",
    "- `document_review`: reviewing a document/spec (not code) for contradictions and unverified claims.",
    "- `review`: pure code/document/architecture review or critique WITHOUT modifying source files.",
    "- `audit`: deep forensic & victory audit of a document, spec, or codebase claims WITHOUT modifying files.",
    "- `discover`: open-ended exploration, hypothesis testing, and knowledge curation (duo discovery).",
    "- `colosseum`: comparing competing designs, approaches, or architectures with a Judge.",
    "",
    "Reply with ONLY one word: `swe`, `swe_light`, `review`, `document_review`, `audit`, `discover`, or `colosseum`.",
    "",
    `<task>\n${escapePromptTags(task)}\n</task>`,
  ].join("\n");
}

function renderContextBlocks(contextBlocks?: string): string {
  const trimmed = contextBlocks?.trim();
  if (!trimmed) return "";
  return `\n\n${trimmed}`;
}

export function buildTeamworkImplementerPrompt(
  task: string,
  contextBlocks?: string,
): string {
  return `You are a Teamwork agent with role: **implementer**.
- **implementer**: Code modification — implement changes cleanly and verify correctness.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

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
  contextBlocks?: string,
  openIssuesLedger?: readonly string[],
): string {
  const ledgerBlock =
    openIssuesLedger && openIssuesLedger.length > 0
      ? `\n\n<cumulative_open_issues_ledger>\n${escapePromptTags(openIssuesLedger.join("\n"))}\n</cumulative_open_issues_ledger>`
      : "";
  return `You are a Teamwork agent with role: **reviewer** (Gate Reviewer).
- **reviewer**: Objective review — assess work quality, verify claims against the actual workspace, and issue a verdict.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}${ledgerBlock}

<implementer_handoff>
${escapePromptTags(implementerReport)}
</implementer_handoff>

## Rules
1. Do NOT modify source files.
2. Independently verify the workspace (inspect modified files, diffs, and test results).
3. Check every requirement in <original_task> verbatim — fail if any requirement was silently narrowed, stubbed, dropped, or if unrequested breaking public API changes were introduced. Do NOT approve work that cheats, skips tests, or leaves fatal defects.
4. Start your response with:
   - \`VERDICT: PASS\` if all requirements are met and verified, OR
   - \`VERDICT: FAIL\` if defects or unverified critical gaps remain.
5. Follow the verdict with concrete, evidence-backed findings (file paths, symbols, commands).`;
}

export function buildTeamworkCriticPrompt(
  task: string,
  subjectReport: string,
  contextBlocks?: string,
  openIssuesLedger?: readonly string[],
): string {
  const ledgerBlock =
    openIssuesLedger && openIssuesLedger.length > 0
      ? `\n\n<cumulative_open_issues_ledger>\n${escapePromptTags(openIssuesLedger.join("\n"))}\n</cumulative_open_issues_ledger>`
      : "";
  return `You are a Teamwork agent with role: **critic**.
- **critic**: Adversarial challenge — stress-test assumptions, find failure modes, edge cases, and propose counter-examples.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}${ledgerBlock}

<subject_report>
${escapePromptTags(subjectReport)}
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
  contextBlocks?: string,
  openIssuesLedger?: readonly string[],
): string {
  const ledgerBlock =
    openIssuesLedger && openIssuesLedger.length > 0
      ? `\n\n<cumulative_open_issues_ledger>\n${escapePromptTags(openIssuesLedger.join("\n"))}\n</cumulative_open_issues_ledger>`
      : "";

  return `You are a Teamwork agent with role: **qa** (QA Fix Round #${round}).
- **qa**: Quality assurance — fix defects only, no unrelated feature work.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}${ledgerBlock}

<implementer_handoff>
${escapePromptTags(implementerReport)}
</implementer_handoff>

<reviewer_findings>
${escapePromptTags(reviewerReport)}
</reviewer_findings>

<critic_findings>
${escapePromptTags(criticReport)}
</critic_findings>

## Rules
1. Fix every valid defect identified by the Reviewer, Critic, and cumulative open-issues ledger with minimal, clean diffs.
2. Add or strengthen tests covering each defect you fixed.
3. Run the full relevant test suite and report exact commands and results.
4. Provide a concise QA Handoff summarizing defects fixed and Verification Record.`;
}

export function buildTeamworkReviewTrackPrompt(
  task: string,
  role: "reviewer" | "critic",
  contextBlocks?: string,
): string {
  const roleDesc =
    role === "reviewer"
      ? "Objective review: assess completeness, correctness, clarity, and verify all claims against the codebase/document."
      : "Adversarial challenge: stress-test assumptions, identify failure modes, security/robustness risks, and propose counter-examples.";

  return `You are a Teamwork agent with role: **${role}** (Document / Codebase Review Track).
- **${role}**: ${roleDesc}

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

## Rules
1. Do NOT modify repository source files.
2. Cite exact file paths, line numbers, symbols, and concrete evidence for every finding.
3. Organize findings by severity (Critical, Major, Minor) and clearly separate facts from inferences.`;
}

export function buildTeamworkSynthesizerPrompt(
  task: string,
  reviewerReport: string,
  criticReport: string,
  contextBlocks?: string,
): string {
  return `You are the Teamwork **Track Synthesizer** (Document / Codebase Review Variant).
Aggregate the independent Reviewer and Critic reports into an authoritative Executive Summary + consolidated technical review.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

<reviewer_report>
${escapePromptTags(reviewerReport)}
</reviewer_report>

<critic_report>
${escapePromptTags(criticReport)}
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
  contextBlocks?: string,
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
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

## Design Lens
${angle}

## Rules
1. Do NOT modify repository source files; inspect the workspace to ground your proposal in real code.
2. Provide a concrete, implementable proposal with exact files/APIs, trade-offs, risks, and a verification plan.`;
}

export function buildTeamworkColosseumVerifierPrompt(
  task: string,
  proposals: readonly { label: string; report: string }[],
  contextBlocks?: string,
): string {
  const formatted = proposals
    .map((p) => `<proposal name="${p.label}">\n${escapePromptTags(p.report)}\n</proposal>`)
    .join("\n\n");

  return `You are the **Teamwork Colosseum Verifier** (independent empirical fact-checker).
Verify the factual claims, referenced files/APIs, constraints, and feasibility of each contender's proposal before the Judge scores them.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

${formatted}

## Rules
1. Do NOT modify repository source files.
2. For each contender, check whether cited files, symbols, and assumptions actually exist and hold true in the workspace.
3. Flag any hallucinated APIs, hidden coupling, or unverified claims so the Judge can weight them accurately.`;
}

export function buildTeamworkJudgePrompt(
  task: string,
  proposals: readonly { label: string; report: string }[],
  contextBlocks?: string,
  verifierReport?: string,
): string {
  const formatted = proposals
    .map((p) => `<proposal name="${p.label}">\n${escapePromptTags(p.report)}\n</proposal>`)
    .join("\n\n");
  const verifierBlock = verifierReport?.trim()
    ? `\n\n<independent_verifier_report>\n${escapePromptTags(verifierReport.trim())}\n</independent_verifier_report>`
    : "";

  return `You are the **Teamwork Colosseum Judge**.
Evaluate the competing proposals below against <original_task> and select the winning approach (or synthesize a superior hybrid).

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

${formatted}${verifierBlock}

## Instructions
1. Score each contender on: Correctness, Simplicity, Edge-Case Safety, and Fit with the existing codebase (incorporating the independent Verifier's findings).
2. Declare a clear winner (or hybrid) and explain why the rejected trade-offs lost.
3. Provide a concrete, actionable implementation blueprint for the winning approach.`;
}

export function buildTeamworkDiscoveryWorkerPrompt(
  task: string,
  role: "explorer" | "empirical_challenger",
  contextBlocks?: string,
): string {
  const roleDesc =
    role === "explorer"
      ? "Deep exploration — map the problem space, code paths, and concrete hypotheses."
      : "Empirical challenge — test hypotheses against real code/runtime evidence and surface counter-examples.";

  return `You are a Teamwork agent with role: **${role}** (Duo Discovery Track).
- **${role}**: ${roleDesc}

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

## Rules
1. Do NOT modify repository source files.
2. Ground every hypothesis and counter-example in exact files, line numbers, symbols, or command outputs.
3. End with **Confirmed Findings**, **Refuted Assumptions**, and **Open Questions**.`;
}

export function buildTeamworkKnowledgeCuratorPrompt(
  task: string,
  explorerReport: string,
  challengerReport: string,
  contextBlocks?: string,
): string {
  return `You are the Teamwork **Knowledge Curator** (Duo Discovery Track).
Consolidate the Explorer and Empirical Challenger findings into a clear, evidence-backed knowledge brief.

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

<explorer_report>
${escapePromptTags(explorerReport)}
</explorer_report>

<empirical_challenger_report>
${escapePromptTags(challengerReport)}
</empirical_challenger_report>

## Instructions
1. Reconcile hypotheses against empirical challenges; keep only evidence-backed conclusions.
2. Present a structured brief: **Verified Facts**, **Refuted Hypotheses**, **Key Trade-offs**, and **Recommended Next Steps**.`;
}

export function buildTeamworkAuditWorkerPrompt(
  task: string,
  role: "forensic_auditor" | "victory_auditor",
  contextBlocks?: string,
): string {
  const roleDesc =
    role === "forensic_auditor"
      ? "Forensic audit — verify every factual claim, dependency, and code/document citation line by line."
      : "Victory audit — verify whether success criteria, edge cases, and acceptance gates are genuinely met without shortcuts.";

  return `You are a Teamwork agent with role: **${role}** (Forensic & Victory Audit Track).
- **${role}**: ${roleDesc}

<original_task>
${escapePromptTags(task)}
</original_task>${renderContextBlocks(contextBlocks)}

## Rules
1. Do NOT modify repository source files.
2. Start your response with \`VERDICT: PASS\` or \`VERDICT: FAIL\`.
3. Follow with concrete, line-cited findings organized by severity (Critical, Major, Minor).`;
}

async function resolveTeamworkMode(
  sessionClient: BoostSessionClient,
  sessionID: string,
  task: string,
  requestedMode: TeamworkMode,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ResolvedTeamworkMode> {
  if (
    requestedMode === "swe" ||
    requestedMode === "swe_light" ||
    requestedMode === "review" ||
    requestedMode === "document_review" ||
    requestedMode === "colosseum" ||
    requestedMode === "discover" ||
    requestedMode === "audit"
  ) {
    return requestedMode;
  }

  try {
    const res = await raceWithTimeout(
      sessionClient.generate({
        sessionID,
        prompt: buildTeamworkClassifyPrompt(task),
      }),
      { signal, timeoutMs, label: "Teamwork mode classification" },
    );
    return parseTeamworkClassifierDecision(res.text, task);
  } catch {
    if (signal?.aborted) throw new Error("Teamwork pipeline aborted.");
    return heuristicClassifyTeamwork(task);
  }
}

async function settleWorkerPair<T extends { sessionID: string; text: string }>(
  first: Promise<T>,
  second: Promise<T>,
  childSessionIDs: string[],
  signal?: AbortSignal,
): Promise<[T, T]> {
  const [r1, r2] = await Promise.allSettled([first, second]);
  throwIfAborted(signal, "Teamwork pipeline");
  if (r1.status === "fulfilled") childSessionIDs.push(r1.value.sessionID);
  if (r2.status === "fulfilled") childSessionIDs.push(r2.value.sessionID);
  if (r1.status === "rejected" && r2.status === "rejected") {
    const e1 = r1.reason instanceof Error ? r1.reason.message : String(r1.reason);
    const e2 = r2.reason instanceof Error ? r2.reason.message : String(r2.reason);
    throw new Error(`Both paired workers failed: ${e1}; ${e2}`);
  }
  // Tolerate a single failure (like Review/Colosseum tracks): synthesize a
  // failure placeholder so gates/synthesizers proceed with the surviving
  // report plus an explicit failure note instead of discarding everything.
  const fallback = (reason: unknown): T =>
    ({
      sessionID: "",
      text: `[Worker failed: ${reason instanceof Error ? reason.message : String(reason)}]`,
    }) as T;
  return [
    r1.status === "fulfilled" ? r1.value : fallback(r1.reason),
    r2.status === "fulfilled" ? r2.value : fallback(r2.reason),
  ];
}

export async function runTeamworkPipeline(
  sessionClient: BoostSessionClient,
  options: TeamworkPipelineOptions,
): Promise<TeamworkPipelineResult> {
  const {
    sessionID,
    task: rawTask,
    additionalContext,
    mode: requestedMode = "auto",
    maxQaRounds = 1,
    workers = 2,
    scopingContext,
    storage,
    maxWorkerTurns,
    maxExplorationCalls,
    modelOverride,
    timeoutMs,
    onProgress,
    signal,
  } = options;

  const notifyProgress = async (status: string): Promise<void> => {
    try {
      await onProgress?.(status);
    } catch {
      // Non-fatal progress callback error
    }
  };

  if (!rawTask.trim()) {
    throw new Error("Teamwork pipeline requires a non-empty task description.");
  }

  const budgetMeta = {
    ...(maxWorkerTurns !== undefined ? { maxTurns: maxWorkerTurns } : {}),
    ...(maxExplorationCalls !== undefined ? { maxExplorationCalls } : {}),
  };

  const parentContext = await extractConversationContext(
    sessionClient,
    sessionID,
  );
  const effectiveContext = mergeAdditionalContext(
    additionalContext,
    parentContext,
  );

  const contextParts: string[] = [];
  if (effectiveContext) {
    contextParts.push(`<additional_context>\n${escapePromptTags(effectiveContext)}\n</additional_context>`);
  }
  if (scopingContext?.trim()) {
    contextParts.push(`<scoping_context>\n${escapePromptTags(scopingContext.trim())}\n</scoping_context>`);
  }
  const contextBlocks = contextParts.length > 0 ? contextParts.join("\n\n") : undefined;
  const task = rawTask;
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

  const clampedMaxQaRounds = Number.isFinite(maxQaRounds) ? Math.max(0, Math.min(3, Math.floor(maxQaRounds))) : 1;
  const childSessionIDs: string[] = [];

  throwIfAborted(signal, "Teamwork pipeline");
  await notifyProgress("Teamwork Phase 1: Selecting workflow track...");
  const mode = await resolveTeamworkMode(
    sessionClient,
    sessionID,
    rawTask,
    requestedMode,
    signal,
    timeoutMs,
  );
  throwIfAborted(signal, "Teamwork pipeline");
  await persist(mode, "running", [{ name: "track_selected", status: "done" }]);

  try {
    if (mode === "swe_light") {
      await notifyProgress("Teamwork SWE Light: Dispatching Implementer...");
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "implement", status: "in_progress" },
      ]);
      const implRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Implementer (Light)",
        buildTeamworkImplementerPrompt(task, contextBlocks),
        modelOverride,
        signal,
        undefined,
        undefined,
        { timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(implRes.sessionID);
      await notifyProgress("Teamwork SWE Light: Dispatching Gate Reviewer...");
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "implement", status: "done" },
        { name: "review_gate", status: "in_progress" },
      ]);
      const revRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Reviewer (Light)",
        buildTeamworkReviewerPrompt(task, implRes.text, contextBlocks),
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(revRes.sessionID);
      const revDecision = parseVerificationDecision(revRes.text);
      const gateVerdict = revDecision.passed ? "PASS" : "FAIL";
      await persist(mode, revDecision.passed ? "completed" : "failed", [
        { name: "track_selected", status: "done" },
        { name: "implement", status: "done" },
        { name: "review_gate", status: revDecision.passed ? "done" : "failed" },
      ]);
      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: `${implRes.text}\n\n---\n### Light Review Gate (${gateVerdict})\n${revRes.text}`,
        gateVerdict,
        gateSummary: revDecision.reason || `Light review gate: ${gateVerdict}`,
      };
    }

    if (mode === "document_review") {
      await notifyProgress("Teamwork Document Review: Dispatching Spec/Document Reviewer...");
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "document_review", status: "in_progress" },
      ]);
      const docPrompt = [
        "You are a Teamwork agent with role: **document_reviewer** (Document & Spec Review Track).",
        "Do NOT modify repository files. Audit the target document/spec for:",
        "1. Internal contradictions, ambiguous requirements, or missing edge cases.",
        "2. Claims that contradict the actual codebase (verify cited paths/symbols).",
        "3. Actionable, prioritized recommendations (Critical / Major / Minor).",
        "",
        `<original_task>\n${escapePromptTags(task)}\n</original_task>`,
        ...(contextBlocks ? ["", contextBlocks] : []),
      ].join("\n");
      const docRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Document Reviewer",
        docPrompt,
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(docRes.sessionID);
      await persist(mode, "completed", [
        { name: "track_selected", status: "done" },
        { name: "document_review", status: "done" },
      ]);
      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: docRes.text,
        gateVerdict: "N/A",
        gateSummary: "Document/spec review completed.",
      };
    }

    if (mode === "discover") {
      await notifyProgress(
        "Teamwork Duo Discovery: Dispatching Explorer & Empirical Challenger in parallel...",
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "duo_discovery", status: "in_progress" },
      ]);
      const [explorerRes, challengerRes] = await settleWorkerPair(
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Explorer",
          buildTeamworkDiscoveryWorkerPrompt(task, "explorer", contextBlocks),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Empirical Challenger",
          buildTeamworkDiscoveryWorkerPrompt(task, "empirical_challenger", contextBlocks),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        childSessionIDs,
        signal,
      );

      await notifyProgress(
        "Teamwork Duo Discovery: Knowledge Curator synthesizing findings...",
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "duo_discovery", status: "done" },
        { name: "knowledge_curation", status: "in_progress" },
      ]);
      const curatorRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Knowledge Curator",
        buildTeamworkKnowledgeCuratorPrompt(
          task,
          explorerRes.text,
          challengerRes.text,
          contextBlocks,
        ),
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(curatorRes.sessionID);

      await persist(mode, "completed", [
        { name: "track_selected", status: "done" },
        { name: "duo_discovery", status: "done" },
        { name: "knowledge_curation", status: "done" },
      ]);

      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: curatorRes.text,
        gateVerdict: "N/A",
        gateSummary:
          "Duo Discovery completed with parallel Explorer + Empirical Challenger + Knowledge Curator.",
      };
    }

    if (mode === "audit") {
      await notifyProgress(
        "Teamwork Audit Track: Dispatching Forensic Auditor & Victory Auditor in parallel...",
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "forensic_and_victory_audit", status: "in_progress" },
      ]);
      const [forensicRes, victoryRes] = await settleWorkerPair(
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Forensic Auditor",
          buildTeamworkAuditWorkerPrompt(task, "forensic_auditor", contextBlocks),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Victory Auditor",
          buildTeamworkAuditWorkerPrompt(task, "victory_auditor", contextBlocks),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        childSessionIDs,
        signal,
      );

      const forensicDecision = parseVerificationDecision(forensicRes.text);
      const victoryDecision = parseVerificationDecision(victoryRes.text);
      const auditVerdict: "PASS" | "FAIL" =
        forensicDecision.passed && victoryDecision.passed ? "PASS" : "FAIL";

      await notifyProgress(
        "Teamwork Audit Track: Synthesizing audit report...",
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "forensic_and_victory_audit", status: "done" },
        { name: "synthesis", status: "in_progress" },
      ]);
      const synthRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Audit Synthesizer",
        buildTeamworkSynthesizerPrompt(
          task,
          forensicRes.text,
          victoryRes.text,
          contextBlocks,
        ),
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(synthRes.sessionID);

      await persist(mode, auditVerdict === "PASS" ? "completed" : "failed", [
        { name: "track_selected", status: "done" },
        { name: "forensic_and_victory_audit", status: "done" },
        { name: "synthesis", status: "done" },
      ]);

      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: synthRes.text,
        gateVerdict: auditVerdict,
        gateSummary: [
          `### Forensic Auditor (${forensicDecision.passed ? "PASS" : "FAIL"})`,
          forensicDecision.reason,
          "",
          `### Victory Auditor (${victoryDecision.passed ? "PASS" : "FAIL"})`,
          victoryDecision.reason,
        ].join("\n"),
      };
    }

    if (mode === "review") {
      await notifyProgress(
        "Teamwork Review Track: Dispatching parallel Reviewer & Critic...",
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "parallel_review", status: "in_progress" },
      ]);
      const [reviewerSettled, criticSettled] = await Promise.allSettled([
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Reviewer",
          buildTeamworkReviewTrackPrompt(task, "reviewer", contextBlocks),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          "Teamwork Critic",
          buildTeamworkReviewTrackPrompt(task, "critic", contextBlocks),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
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

      await notifyProgress(
        "Teamwork Review Track: Synthesizing executive summary...",
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "parallel_review", status: "done" },
        { name: "synthesis", status: "in_progress" },
      ]);
      const synthRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Track Synthesizer",
        buildTeamworkSynthesizerPrompt(task, reviewerText, criticText, contextBlocks),
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(synthRes.sessionID);

      await persist(mode, "completed", [
        { name: "track_selected", status: "done" },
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
      const contenderCount = Number.isFinite(workers) ? Math.max(2, Math.min(5, Math.floor(workers))) : 2;
      await notifyProgress(
        `Teamwork Colosseum: Dispatching ${contenderCount} competing contenders in parallel...`,
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "contenders", status: "in_progress" },
      ]);

      const contenderSettled = await Promise.allSettled(
        Array.from({ length: contenderCount }, (_, idx) =>
          runIsolatedWorker(
            sessionClient,
            sessionID,
            `Teamwork Colosseum Contender #${idx + 1}`,
            buildTeamworkColosseumWorkerPrompt(
              task,
              idx + 1,
              contenderCount,
              contextBlocks,
            ),
            modelOverride,
            signal,
            undefined,
            undefined,
            { readOnly: true, timeoutMs, ...budgetMeta },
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

      await notifyProgress("Teamwork Colosseum: Independent Verifier checking contender claims...");
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "contenders", status: "done" },
        { name: "verifier", status: "in_progress" },
      ]);
      const verifierRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Colosseum Verifier",
        buildTeamworkColosseumVerifierPrompt(task, proposals, contextBlocks),
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(verifierRes.sessionID);

      await notifyProgress("Teamwork Colosseum: Judge evaluating proposals...");
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "contenders", status: "done" },
        { name: "verifier", status: "done" },
        { name: "judge", status: "in_progress" },
      ]);
      const judgeRes = await runIsolatedWorker(
        sessionClient,
        sessionID,
        "Teamwork Colosseum Judge",
        buildTeamworkJudgePrompt(task, proposals, contextBlocks, verifierRes.text),
        modelOverride,
        signal,
        undefined,
        undefined,
        { readOnly: true, timeoutMs, ...budgetMeta },
      );
      childSessionIDs.push(judgeRes.sessionID);

      await persist(mode, "completed", [
        { name: "track_selected", status: "done" },
        { name: "contenders", status: "done" },
        { name: "verifier", status: "done" },
        { name: "judge", status: "done" },
      ]);

      return {
        runId,
        mode,
        qaRoundsExecuted: 0,
        childSessionIDs,
        report: judgeRes.text,
        gateVerdict: "N/A",
        gateSummary: `Colosseum evaluated ${proposals.length}/${contenderCount} independent proposals via independent Verifier + Teamwork Judge.${failedContenders.length > 0 ? ` (${failedContenders.length} failed)` : ""}`,
      };
    }

    // Default: SWE Track (Implementer -> Parallel Reviewer + Critic Gate -> QA Fix Loop)
    await notifyProgress("Teamwork SWE: Dispatching Implementer...");
    await persist(mode, "running", [
      { name: "track_selected", status: "done" },
      { name: "implementer", status: "in_progress" },
    ]);
    const implRes = await runIsolatedWorker(
      sessionClient,
      sessionID,
      "Teamwork Implementer",
      buildTeamworkImplementerPrompt(task, contextBlocks),
      modelOverride,
      signal,
      undefined,
      undefined,
      { timeoutMs, ...budgetMeta },
    );
    childSessionIDs.push(implRes.sessionID);

    let currentReport = implRes.text;
    let qaRoundsExecuted = 0;
    let gateVerdict: "PASS" | "FAIL" = "FAIL";
    let gateSummary = "";
    const openIssuesLedger: string[] = [];

    for (let attempt = 0; attempt <= clampedMaxQaRounds; attempt++) {
      await notifyProgress(
        `Teamwork SWE: Running parallel Gate Reviewer & Critic (check #${attempt + 1})...`,
      );
      await persist(mode, "running", [
        { name: "track_selected", status: "done" },
        { name: "implementer", status: "done" },
        {
          name: "qa_gate",
          status: "in_progress",
          summary: `Gate check #${attempt + 1}`,
        },
      ]);

      const [reviewerRes, criticRes] = await settleWorkerPair(
        runIsolatedWorker(
          sessionClient,
          sessionID,
          `Teamwork Gate Reviewer #${attempt + 1}`,
          buildTeamworkReviewerPrompt(task, currentReport, contextBlocks, openIssuesLedger),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        runIsolatedWorker(
          sessionClient,
          sessionID,
          `Teamwork Critic #${attempt + 1}`,
          buildTeamworkCriticPrompt(task, currentReport, contextBlocks, openIssuesLedger),
          modelOverride,
          signal,
          undefined,
          undefined,
          { readOnly: true, timeoutMs, ...budgetMeta },
        ),
        childSessionIDs,
        signal,
      );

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

      openIssuesLedger.push(
        `- Gate Check #${attempt + 1}: Reviewer=${revDecision.passed ? "PASS" : "FAIL"} (${revDecision.reason}); Critic=${critDecision.passed ? "PASS" : "FAIL"} (${critDecision.reason})`,
      );

      gateVerdict = "FAIL";
      if (attempt < clampedMaxQaRounds) {
        qaRoundsExecuted++;
        await notifyProgress(
          `Teamwork SWE: Gate found defects; running QA Fix Round #${qaRoundsExecuted}...`,
        );
        await persist(mode, "running", [
          { name: "track_selected", status: "done" },
          { name: "implementer", status: "done" },
          {
            name: `qa_fix_${qaRoundsExecuted}`,
            status: "in_progress",
            summary: `QA Fix Round #${qaRoundsExecuted}`,
          },
        ]);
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
            contextBlocks,
            openIssuesLedger,
          ),
          modelOverride,
          signal,
          undefined,
          undefined,
          { timeoutMs, ...budgetMeta },
        );
        childSessionIDs.push(qaRes.sessionID);
        currentReport = qaRes.text;
      }
    }

    await persist(mode, gateVerdict === "PASS" ? "completed" : "failed", [
      { name: "track_selected", status: "done" },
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
