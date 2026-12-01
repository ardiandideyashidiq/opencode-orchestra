# AGENTS.md — opencode-orchestra

Model-agnostic OpenCode V2 (`@opencode/plugin`) plugin implementing `/boost`, `/teamwork`, and `/swarm` multi-agent orchestration pipelines.

## Setup & commands

- Runtime/toolchain: **Bun** + **TypeScript** (`"type": "module"`, `NodeNext` resolution).
- `bun install` — install `@opencode/plugin` and dev dependencies.
- `bun run typecheck` — `tsc --noEmit`.
- `bun run build` — compile `src/` into `dist/`. Always rebuild after editing `src/` so `opencode.jsonc` (`"./"`) loads fresh JS.
- `bun test` — run all unit/contract tests in `tests/` (fast, offline, no live LLM calls).

## Layout & entrypoints

- `src/index.ts` — `Plugin.define({ id: "opencode.orchestra" })`; registers slash commands (`boost`, `teamwork`, `swarm`) via `ctx.command.transform` and tools (`boost`, `teamwork`, `swarm`, `swarm_board_post`, `swarm_board_read`) via `ctx.tool.transform`.
- `src/pipeline.ts` — `/boost` 3-phase pipeline (`DeepCoder` / `DeepInvestigator` + adversarial `ImprovementWorker` + Orchestrator spot-check) and shared `runIsolatedWorker()`.
- `src/teamwork.ts` — `/teamwork` tracks (`swe`, `review`, `colosseum`) with optional `scopingContext` and `ctx.storage` milestone persistence.
- `src/swarm.ts` — `/swarm` parallel orchestration (`fanout`, `pipeline`) with `ctx.storage` shared message board and optional per-worker `ctx.worktree` isolation.
- `src/board.ts` — `PluginStorage` helpers for `swarm:board:<boardId>` and `teamwork:run:<runId>`.
- `src/parser.ts` — CLI flag parsers, `provider/model` parser, assistant message extractor, slice/verdict parsers.
- `src/prompts.ts` — model-agnostic prompt templates for `/boost`.
- `opencode.jsonc` — local plugin registration (`"package": "./"`; bare `"."` is treated by OpenCode as an npm package spec and fails).
- `docs/` — architecture, configuration, and reverse-engineering notes (`docs/README.md`).

## OpenCode V2 quirks & invariants

- **Slash commands must use `ctx.session.prompt(...)`**: `ctx.session.synthetic({ resume: false })` only queues an inbox item without starting a main-window turn or generating a session title. Command handlers dispatch `ctx.session.prompt` so the active agent acts as the visible Orchestrator and calls the `boost`/`teamwork`/`swarm` tools (which stream `context.progress`).
- **Explicit model inheritance**: Omitting `model` on `ctx.session.create` falls back to OpenCode's global default model rather than the parent session's active model. `runIsolatedWorker()` explicitly resolves `parent.model` via `sessionClient.get({ sessionID: parentID })` unless `modelOverride` is set.
- **Worktree `location` vs `parentID`**: OpenCode ignores `location` when `parentID` is set on `session.create`. When `--worktree` is active, `runIsolatedWorker()` omits `parentID` and passes `location: { directory }` while still passing the resolved `effectiveModel`.
- **Non-fatal storage & cleanup**: `ctx.storage` persistence errors in Teamwork/Swarm are non-fatal; Swarm worktrees created via `ctx.worktree.create` must always be removed in `finally`.

## Tests

- `tests/` uses `bun:test` with in-memory `BoostSessionClient` and `PluginStorage` fakes (no network, no sleeps, no shared mutable state across tests).
- Run `bun run typecheck && bun run build && bun test` after every code change.
