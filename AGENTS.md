# AGENTS.md — opencode-orchestra

Model-agnostic OpenCode V2 (`@opencode/plugin`) plugin implementing `/boost`, `/teamwork`, and `/swarm` multi-agent orchestration pipelines.

## Setup & commands

- Runtime/toolchain: **Bun** + **TypeScript** (`"type": "module"`, `NodeNext` resolution).
- `bun install` — install `@opencode/plugin` and dev dependencies.
- `bun run typecheck` — `tsc --noEmit && tsc -p tsconfig.test.json` (src + tests; test-type drift fails here, not at runtime).
- `bun run build` — compile `src/` into `dist/`. Always rebuild after editing `src/` so local configs using `"package": "./"` load fresh JS.
- `bun test` — run all unit/contract tests in `tests/` (fast, offline, no live LLM calls).
- Local dev config: no `opencode.jsonc` is committed to this repo — add `"package": "./"` to `plugins` in your own project/global config (use `"./"`, not `"."`; OpenCode reads bare `"."` as an npm package spec).
- Publishing: `dist/` is the published artifact (`package.json` `files: ["dist"]`, `main`/`exports` → `dist/index.js`); `prepublishOnly` runs `typecheck` + `build` + `test` before `bun publish`.

## Layout & entrypoints

- `src/index.ts` — `Plugin.define({ id: "opencode.orchestra" })`; registers slash commands (`boost`, `teamwork`, `swarm`) via `ctx.command.transform`, tools (`boost`, `teamwork`, `swarm`, `swarm_board_post`, `swarm_board_read`, `swarm_board_head`, `swarm_wait_check`) via `ctx.tool.transform`, session hooks (`context`, `experimental.idle`) via `ctx.session.hook`, and returns a `Cleanup` handler that disposes all registrations and resets session state.
- `src/pipeline.ts` — `/boost` 3-phase pipeline (`DeepCoder` / `DeepInvestigator` + adversarial `ImprovementWorker` with adaptive early-stop + Orchestrator spot-check) and shared `runIsolatedWorker()`.
- `src/teamwork.ts` — `/teamwork` tracks (`swe`, `review`, `colosseum`, `audit`, `discover`) with optional `scopingContext` (`--no-interview` / `[skip-interview]`), SWE cumulative open-issues ledger, Colosseum proof verifier, `Promise.allSettled` sibling lifecycle handling, and `ctx.storage` milestone persistence.
- `src/swarm.ts` — `/swarm` parallel orchestration (`fanout`, `pipeline`) with `ctx.storage` multi-channel shared message board, `@mention` peer routing, idle park-guard, and optional per-worker `ctx.worktree` isolation.
- `src/board.ts` — `PluginStorage` helpers for `swarm:board:<boardId>` (channels, `@mention` routing, peer-wait cursors) and `teamwork:run:<runId>`.
- `src/context.ts` — prior-turn conversation context extraction (dropping active orchestrator prompts) and `hasReportUnresolvedGaps()` gap detection (`Fatal Functional Bug`, `Shallow Verification`, `Critical`/`Blocking`, `VERDICT: FAIL`, `Remaining Questions & Gaps`).
- `src/session-registry.ts` — runtime session state & hooks: read-only tool stripping (including shell tools) via `session.hook("context")`, bounded coordinator role reminders, and Swarm worker read-cursor / `experimental.idle` park-guard.
- `src/parser.ts` — CLI flag parsers, `provider/model` parser, assistant message extractor, slice/verdict parsers, and `heuristicClassifyTeamwork`.
- `src/prompts.ts` — model-agnostic prompt templates for `/boost` (plus `escapePromptTags()` delimiter neutralization shared by teamwork/swarm/verify prompts).
- `src/dispatch.ts` — background dispatch, run registry (capped retention), and verified/blocked completion messages.
- `src/verify.ts` — independent evidence verification (`verifyReportAutomatically`) with abort/timeout racing.
- `src/swarm-control.ts` — dynamic `swarm_spawn` control plane (roster reservation, worktree rollback, `@mention` wakeups).
- `src/skills.ts` — Orchestra skill definitions registered via `skill.transform`.
- `src/tui.ts` — TUI sidebar plugin (`./tui` export) showing live Boost/Teamwork/Swarm workers.
- `dist/` — generated JS/declarations from `src/` (`tsc`); published entrypoint (`package.json` `main`/`exports` → `dist/index.js`) and only file included in the npm package (`files: ["dist"]`).
- `docs/` — architecture, configuration, and reverse-engineering notes (`docs/README.md`).

## OpenCode V2 quirks & invariants

- **Slash commands keep the original text and delegate through the private context hook.** The main session yields while workers and an independent verifier finish. Completion resumes it with the verified answer or a blocker, without relaying internal handoffs.
- **Explicit model inheritance**: Omitting `model` on `ctx.session.create` falls back to OpenCode's global default model rather than the parent session's active model. `runIsolatedWorker()` explicitly resolves `parent.model` via `sessionClient.get({ sessionID: parentID })` unless `modelOverride` is set.
- **Worktree `location` vs `parentID`**: OpenCode ignores `location` when `parentID` is set on `session.create`. When `--worktree` is active, `runIsolatedWorker()` omits `parentID` and passes `location: { directory }` while still passing the resolved `effectiveModel`.
- **Runtime hooks & cleanup**: `setup()` must collect `Registration` handles from `command.transform`, `tool.transform`, and `session.hook` and return a `Cleanup` function that disposes them and clears `src/session-registry.ts`. Coordinator role reminder registrations are bounded by TTL and max injections (and cleared on `experimental.idle` for `boost`/`swarm`) to prevent leaks on abandoned commands.
- **Abort safety & non-fatal storage**: `runIsolatedWorker()` attaches `.catch(() => {})` to `sessionClient.wait(...)` before racing against `AbortSignal` to avoid unhandled rejections on interrupt. `ctx.storage` persistence errors in Teamwork/Swarm are non-fatal; Swarm worktrees created via `ctx.worktree.create` must always be removed in `finally`.

## Tests

- `tests/` (`boost.test.ts`, `teamwork.test.ts`, `swarm.test.ts`, `reliability.test.ts`, `parity.test.ts`, `dispatch.test.ts`, `tui.test.ts`, `v2-contracts.test.ts`, `security-fixes.test.ts`) uses `bun:test` with in-memory `BoostSessionClient` and `PluginStorage` fakes (no network, no sleeps, no shared mutable state across tests).
- Run `bun run typecheck && bun run build && bun test` after every code change.
