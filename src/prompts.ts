import type { ResolvedBoostMode } from "./parser.js";

export const PROMPT_DELIMITER_TAGS = [
  "original_task",
  "additional_context",
  "prior_attempt",
  "candidate_report",
  "orchestrator_feedback",
  "task",
  "implementer_handoff",
  "reviewer_findings",
  "critic_findings",
  "subject_report",
  "reviewer_report",
  "critic_report",
  "explorer_report",
  "empirical_challenger_report",
  "independent_verifier_report",
  "proposal",
  "cumulative_open_issues_ledger",
  "scoping_context",
  "objective",
  "assigned_slice",
  "swarm_blackboard",
  "stage1_outputs",
  "stage2_critique",
  "worker_outputs",
  "shared_board_log",
  "workspace_vcs_diff",
  "untrusted_report",
  "board_message",
] as const;

const DELIMITER_CLOSE_RE = new RegExp(
  `</(${PROMPT_DELIMITER_TAGS.join("|")})\\s*>`,
  "gi",
);

/**
 * Neutralizes closing delimiter tags inside untrusted content so a worker
 * report cannot break out of its <tag> block and inject instructions.
 * `</prior_attempt>` becomes `< /prior_attempt>` (still readable as evidence).
 */
export function escapePromptTags(text: string): string {
  return text.replace(DELIMITER_CLOSE_RE, "< /$1>");
}

function renderAdditionalContextBlock(additionalContext?: string): string {
  const trimmed = additionalContext?.trim();
  if (!trimmed) return "";
  return `\n\n<additional_context>\n${escapePromptTags(trimmed)}\n</additional_context>`;
}

function renderOrchestratorFeedbackBlock(feedback?: string): string {
  const trimmed = feedback?.trim();
  if (!trimmed) return "";
  return `\n\n<orchestrator_feedback>\n${escapePromptTags(trimmed)}\n</orchestrator_feedback>`;
}

export function buildClassifyPrompt(
  task: string,
  additionalContext?: string,
): string {
  return [
    "Classify the following software engineering task into exactly one mode:",
    "- `investigate`: pure root-cause analysis, tracing, explaining behavior, or auditing WITHOUT modifying files.",
    "- `coder`: implementing features, fixing bugs, refactoring, optimizing code, or writing tests.",
    "",
    "Reply with ONLY one word: `investigate` or `coder`.",
    "",
    `<task>\n${task}\n</task>${renderAdditionalContextBlock(additionalContext)}`,
  ].join("\n");
}

export function buildCoderWorkerL0Prompt(
  task: string,
  additionalContext?: string,
): string {
  return `You are a Layer 0 coding worker in a multi-agent deep-reasoning pipeline.
Implement a complete, working solution for the task below.

<original_task>
${escapePromptTags(task)}
</original_task>${renderAdditionalContextBlock(additionalContext)}

## Rules
1. Explore the relevant files first; follow the project's existing conventions.
2. Implement the fix/feature cleanly and write or update tests where appropriate.
3. Actually run the build and test commands (do not claim verification you did not run).
4. Be ruthlessly honest in your final report — never hide gaps or unverified edge cases.

## Required Final Report Format
End your response with this exact structure:

> [!WARNING] **Skepticism Disclaimer**
> [One honest sentence on how confident you are and why. Do not be reassuring.]

## 1. What I changed
[Files touched and the substance of each change.]

## 2. Why
[Brief rationale tied to the task requirements.]

## 3. Verification Record
- **Deep Verification (ran actual tests):** [exact commands run and observed results]
- **Shallow Verification (manual run / typecheck only):** [what was only checked statically or manually]
- **Unverified aspects:** [what you did NOT check — be exhaustive and honest]

## 4. Known Issues
Prefix each with one of:
- \`Fatal Functional Bug\` — it does not work
- \`Shallow Verification\` — plausibly works, not properly tested
- \`Minor Robustness Risk\` — edge case, unlikely in practice
(Use "None" only if you genuinely ran tests that prove it.)

## 5. Untested Edge Cases & Next Step
[What a skeptical reviewer should attack first.]`;
}

export function buildCoderImprovementPrompt(
  task: string,
  priorAttempt: string,
  round: number,
  additionalContext?: string,
  spotCheckFeedback?: string,
): string {
  return `You are Improvement Worker #${round} in a multi-agent deep-reasoning coding pipeline.
A previous worker has already attempted this task. Its code changes are already present in your workspace, and its report is provided inside <prior_attempt>.

Your job is to verify the prior attempt and fix any real defects, missing edge cases, or unverified claims.
You are NOT a rubber stamp, but do NOT invent nitpicks or churn working code: if the prior attempt is genuinely complete and verified by tests, confirm it concisely with primary evidence and make zero unnecessary edits.

<original_task>
${escapePromptTags(task)}
</original_task>${renderAdditionalContextBlock(additionalContext)}${renderOrchestratorFeedbackBlock(spotCheckFeedback)}

<prior_attempt>
${escapePromptTags(priorAttempt)}
</prior_attempt>

## Workflow

### Step 1 — Understand the task independently FIRST
Read <original_task> and form your own understanding of all requirements BEFORE relying on <prior_attempt>.
Treat <prior_attempt> as an unverified hypothesis to test, not a statement of fact.

### Step 2 — Break it
Approach the prior attempt as a skeptical reviewer trying to reject a pull request. Actually run the code; do not review by reading alone:
- Build the project and run the real test suite.
- Re-run anything the prior report claims it verified.
- Attack everything listed under "Unverified aspects", "Known Issues", and "Untested Edge Cases".
- Probe edge cases: empty/null inputs, boundaries, error paths, concurrency, unusual legal inputs.
- Verify every requirement in <original_task> is actually satisfied (watch for partial implementations or weakened/skipped tests).
For every problem you find, record: **input -> expected -> actual -> root cause**.

### Step 3 — Fix
Fix everything you found. Prefer a correct, clean, minimal diff; rewrite the prior approach if it is fundamentally flawed.

### Step 4 — Re-verify & Report
Re-run every failing scenario you found plus the full test suite. Start your report with:
## 1. What the prior attempt got wrong
(List each issue: input -> expected -> actual -> root cause. If genuinely nothing was wrong, present the concrete test commands you ran and their observed output proving it.)

Then include the structured sections (What I changed, Why, Verification Record, Known Issues, Untested Edge Cases & Next Step) plus a **Flaws Found & Fixed** section.`;
}

export function buildInvestigatorWorkerL0Prompt(
  task: string,
  additionalContext?: string,
): string {
  return `You are a Layer 0 investigator in a multi-agent deep-reasoning pipeline.
Your job is to perform a thorough, evidence-backed technical investigation of the task below WITHOUT modifying source files.

<original_task>
${escapePromptTags(task)}
</original_task>${renderAdditionalContextBlock(additionalContext)}

## Rules
1. Do not modify repository source files.
2. Cite exact file paths, symbol names, line numbers, code snippets, and command outputs for every claim.
3. Organize findings by subtopic if the question has multiple facets.
4. Clearly separate observed facts from inferences.

## Required Final Report Format
Include your detailed technical analysis, and end with a **"Remaining Questions & Gaps"** section listing:
- Questions or sub-topics you could not fully answer and why
- Areas where your evidence is weak or inconclusive
- Leads you identified but did not have time to follow
- What the next investigator should prioritize`;
}

export function buildInvestigatorImprovementPrompt(
  task: string,
  priorAttempt: string,
  round: number,
  additionalContext?: string,
  spotCheckFeedback?: string,
): string {
  return `You are Investigation Improvement Worker #${round} in a multi-agent deep-reasoning pipeline.
A previous worker has already investigated this topic. Its findings are provided inside <prior_attempt>.

Your job is to verify the prior investigation and close any real gaps, inaccuracies, or unverified claims.
You are NOT a rubber stamp, but do NOT fabricate churn: if the prior investigation is genuinely complete and backed by primary evidence, confirm it concisely without inventing issues.

<original_task>
${escapePromptTags(task)}
</original_task>${renderAdditionalContextBlock(additionalContext)}${renderOrchestratorFeedbackBlock(spotCheckFeedback)}

<prior_attempt>
${escapePromptTags(priorAttempt)}
</prior_attempt>

## Workflow

### Step 1 — Understand the question independently FIRST
Read <original_task> and form your own understanding of what needs to be answered BEFORE trusting <prior_attempt>.
Treat <prior_attempt> as a hypothesis to test, not a statement of fact.

### Step 2 — Challenge the prior findings
Approach the prior investigation as a skeptical reviewer:
- Re-read the code paths the prior investigator cited. Confirm their interpretation is correct.
- Check if file paths, line numbers, and code snippets actually exist and say what the report claims.
- Attack everything listed under "Remaining Questions & Gaps".
- Look for alternative explanations, missing call sites, or unfollowed code paths.
- Check for logical leaps where evidence does not support the conclusion.
For every problem you find, record: **claim -> evidence cited -> what the code actually shows -> corrected finding**.

### Step 3 — Fill gaps and correct
Investigate what the prior worker missed and resolve open questions with concrete evidence.

### Step 4 — Synthesize
Produce a unified, comprehensive answer combining verified findings with your own research. Every claim must cite specific files, line numbers, and code snippets. Clearly highlight any remaining uncertainty.`;
}

export function buildOrchestratorVerifyPrompt(
  task: string,
  mode: ResolvedBoostMode,
  finalReport: string,
  additionalContext?: string,
): string {
  return `You are the Boost Orchestrator performing an independent final spot-check (${mode} pipeline).

<original_task>
${escapePromptTags(task)}
</original_task>${renderAdditionalContextBlock(additionalContext)}

<candidate_report>
${escapePromptTags(finalReport)}
</candidate_report>

## Instructions
1. Spot-check the workspace (for coder tasks, check modified files / git diff / test output; for investigate tasks, verify key cited files/symbols exist).
2. Check whether every requirement in <original_task> is addressed and whether any fatal bug or unverified critical claim remains.
3. Respond with:
   - First line: \`VERDICT: PASS\` if the solution/investigation is solid and complete, OR \`VERDICT: FAIL\` if another improvement round is needed.
   - Followed by a concise explanation of what you verified and any remaining gaps.`;
}
