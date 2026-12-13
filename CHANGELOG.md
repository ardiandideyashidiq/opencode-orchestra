# Changelog

All notable changes to `opencode-orchestra` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.6.0] - 2026-12-13

### Added
- **Boost Solo vs Delegation routing & worktree isolation**: added `--solo`/`--fast`, `--delegate`/`--deep`, `--worktree`, and `--no-verify` flags/schema options, `RunRegistry` `ctx.storage` snapshot persistence + locked `hydrate()`, and resilient markdown/JSON parsing for gap detection (`hasReportUnresolvedGaps`) and verification outputs.
- **Swarm structured task board & stall detection**: added `swarm_task` (`create`/`update`/`list` with worker reassignment guards) and `swarm_board_status` (`detectBoardStalls`, including `@#channel` mentions), `replyTo` parent-author wakeup & peer-wait routing, `worktreeFallback` read-only enforcement in `swarm_spawn`, and `visibleWorkers` support for worktree sessions in `src/tui.ts`.

### Fixed
- **Teamwork parsing & interview/audit hardening**: preserved multi-line formatting and indentation when stripping `[skip-interview]` in `parseTeamworkArgs`, added an early empty-task guard in `runTeamworkPipeline`, aligned `dispatchDirective` to mention both `question` and `ask_question`, and hardened Victory Audit integration.

## [2.5.2] - 2026-12-11

### Fixed
- **Teamwork gate FAIL no longer reported as verified**: `launchTeamwork` maps `gateVerdict === "FAIL"` to a blocked completion instead of always returning a verified answer.
- **Read-only guard strengthened**: normalized tool-name matching (camelCase/kebab) and delegation/control tools (`subagent`, `task`, `swarm_kill`, `swarm_model`, `swarm_channel`, `swarm_title`, `orchestra_cancel`) are now stripped/blocked in read-only sessions.
- **Board/control authorization**: `swarm_board_post`/`read`/`wait_check` author and cursor identity derive from the caller session (impersonation rejected); coordinator-only operations and `orchestra_cancel`/`orchestra_status` check board/run ownership.
- **Swarm spawn race & orphans**: roster names are reserved before any `await`, failed spawns roll back session/worktree, `tasks` is capped at 6 with settle semantics.
- **Worktree merge labels from worker records**, `switchModel` no longer reports success when the host lacks `switchModel`, prompt delimiters escaped against untrusted reports, and secrets redacted from forwarded conversation context.

### Added
- **Per-worker timeout** (`workerTimeoutMs` plugin option, default 10m): `prompt`/`wait`/`context`/`generate`, the independent verifier, and the dynamic swarm control plane are raced against abort+timeout and interrupt hung workers.
- **Board bounds & locking**: all channel mutations serialized, board capped at 1000 posts with oversized messages truncated, `@#channel` wakeups honored by peer-wait checks, and spawned workers' channels actually created/subscribed.

### Changed
- `settleWorkerPair` tolerates a single worker failure (synthesizes a failure placeholder; throws only when both fail); `swe_light` persists `failed` on gate FAIL; `swarm_kill` is exact-name only.
- Run registry retains at most 100 finished runs; slash commands respect the pending-run guard; structured JSON logging for cleanup/delivery errors and missing host hooks.

## [2.5.1] - 2026-12-11

### Fixed
- **Preserve read-only native tools in `applyContextHook`**: strip only mutating, shell, and delegation tools during `ORCHESTRA_COMPLETION`, `pendingRuns`, `generatorInvocations` guard, and `coordinatorMeta.directive` instead of clearing `event.tools` to `{}`.
- **Remove redundant double verification** on `/boost` and `/teamwork` (`launchBoost` / `launchTeamwork`), and tighten `dispatchDirective` / `EMPTY_TASK_DIRECTIVE` to prohibit pre-delegation preamble text.
- **Wire `runRegistry` (`signal`, `onProgress`)** into `boost`, `teamwork`, and `swarm` tool handlers so `orchestra_status` and `orchestra_cancel` work for tool-triggered runs.
- **Swarm board schema & channel consistency**: add `limit` parameter to `swarm_board_read` and align `swarm_board_post` default channel description to `"main"`.

## [2.5.0] - 2026-12-11

### Added
- **Quiet delegation & verified-only completion** (PR #2): pending `/boost`, `/teamwork`, and `/swarm` sessions hold the coordinator (`holdCoordinator`) and strip tools until independent verification completes; completion turns carry `ORCHESTRA_COMPLETION` metadata and deliver only the verified answer or actionable blocker without internal handoffs.
- **Boost sidebar history clear** (`/boost-clear-history`, palette: *"Clear Boost sidebar history"*): session-scoped hiding of completed Boost worker rows without touching active workers.
- **Native OpenCode `question` tool for `/teamwork` scoping interviews**: `registerCoordinatorSession` supports `allowedTools`, preserving `question` alongside `teamwork` and instructing the coordinator to gather scoping answers via `question` before dispatching `teamwork` with `scopingContext`.

## [2.4.1] - 2026-12-06

### Changed
- Bump package version to `2.4.1`.

## [2.4.0] - 2026-12-06

### Added
- **Swarm channel lifecycle (`swarm_channel`)**: `create`, `list`, `subscribe`, `unsubscribe`, and `archive` (rejecting new posts to archived channels while keeping history readable), default channel `"main"`, `channel: "*"`, plus `@#channel` and numbered group `@prefix` routing.
- **Standalone `swarm_title` tool**, `forkFrom` (working-set context fork simulation), and `channels[]` on `swarm_spawn`.
- **Roster & worktree invariants**: worker name validation (`^[a-z0-9][a-z0-9_-]{0,23}$`), reserved name blocking (`all`, `coordinator`, `coordinator-*`), killed-name immutability, group kill (`<prefix>-1..k`), and automatic `worktree.remove()` on `kill()`/`killAll()`.
- **Built-in skill `orchestra-swarm-narrator`** for read-only board progress summaries.
- **Orchestration guardrail hooks**: live `registerWorkerTurnLimit` & `registerExplorationBudget` (80% warning in `context` hook, hard cap in `tool.hook("execute.before")`), plus `registerMaxGeneratorInvocations` (tool stripping + final-turn nudge).

### Fixed
- `resolveTeamworkMode`, `readPluginConfig`, and `formatTeamworkOutput` now properly route and format `swe_light` and `document_review`.
- `Boost Orchestrator Verify` now uses `readOnly: mode !== "coder"` so coding verifiers can execute tests.
- Strengthened `buildCoderImprovementPrompt` with explicit evidence-on-clean reporting and strengthened fallback `[Orchestrator Role Reminder]` against inline pre-work.

## [2.3.0] - 2026-12-06

### Added
- `swarm_spawn` sharding via `tasks[]` and `n`, per-worker `--worktree` isolation (`useWorktree: true`), and board `title` display in `swarm_board_status`.
- Verbatim requirement anti-drift audit rules in Teamwork Gate Reviewer prompts.

## [2.2.0] - 2026-12-06

### Added
- `readBoardBySeqs` (`seqs` parameter on `swarm_board_read`), `swarm_board_status` live status table, `swarm_model` live model switching without killing worker history, and `orchestra-swarm-monitor` stall-detection skill.
- `tool.hook("execute.before")` defense-in-depth read-only & turn-limit guard.
- New `/teamwork` tracks: `swe_light` (`--swe-light` / `--light`) and `document_review` (`--doc-review` / `--document-review`).

## [2.1.0] - 2026-12-06

### Added
- Built-in OpenCode V2 skills via `ctx.skill.transform` (`orchestra-dispatch`, `orchestra-swarm-protocol`, `orchestra-verification-discipline`).
- `session.hook("compaction")` to preserve active `runID` and Swarm worker identity across compaction.
- `session.hook("retry")` bounded exponential backoff for transient Swarm worker errors.
- Automatic `ctx.vcs.diff()` injection into `<workspace_vcs_diff>` for verifiers.
- Multi-pipeline TUI sidebar support (`Boost`, `Teamwork`, `Swarm`, `Orchestra Verifier`).

### Fixed
- Blocked `swarm_spawn` in `READ_ONLY_STRIPPED_TOOLS`.
- Removed adversarial churn pressure from `ImprovementWorker` prompts.
- Tracked `"failed"` status and board error reporting in `SwarmControlPlane` instead of silently parking crashed workers as `"waiting"`.

## [2.0.0] - 2026-12-06

### Added
- **Direct slash-command dispatch** for `/boost <task>`, `/swarm <task>`, and `/teamwork --no-interview <task>`, eliminating 2-hop LLM indirection.
- **Reactive Swarm Control Plane** (`swarm_spawn`, `swarm_status`, `swarm_kill`) with persistent `waiting` workers and reactive `@mention` wakeup via `ctx.session.synthetic({ resume: true })`.
- **Instance-scoped `RunRegistry`** with `AbortController` propagation, `Cleanup` cancellation, and `orchestra_status` / `orchestra_cancel` tools.
- Full 5W+1H documentation rewrite (`docs/README.md`, `docs/architecture.md`, `docs/configuration.md`, `docs/reverse-engineering.md`) plus `docs/opencode-v2-api.md` and `docs/v2-redesign.md`.
- Deterministic V2 contract test suite (`tests/v2-contracts.test.ts`).

### Fixed
- Synced `swarm_board_post` and `swarm_board_read` schemas (`channel`, `workerId`), wired `markSwarmWorkerRead`, and fixed `!p.to` broadcast override in `checkPeerWait`.
- Preserved `--worktree` directories on successful Swarm runs instead of force-deleting worker edits in `finally`.
- Fixed `verificationMode()` for `auto`/`swe`, `parseVerificationOutput` truncation on `NOTE:`/`HTTP:`/`TODO:`, `parseTeamworkClassifierDecision` `"answer"`/`"swe"` substring trap, and invalid flag token swallowing.
- Hardened read-only isolation on `verifyReportAutomatically` and `READ_ONLY_STRIPPED_TOOLS`, and fixed `experimental.idle` concurrent race & `lastSeenSeq` mutation order.
- Always merge `parentContext` + `additionalContext` and fixed backwards context scan for tool-heavy sessions.

## [1.1.0] - 2026-12-05

### Added
- Background Orchestra execution and Boost activity TUI sidebar (`./tui`).
