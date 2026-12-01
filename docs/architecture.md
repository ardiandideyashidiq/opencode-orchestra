# Arsitektur & Cara Kerja

`opencode-orchestra` mengadaptasi tiga pola orkestrasi multi-agen (`owl` / `/boost`, `/teamwork`, dan `/swarm`) ke dalam API OpenCode V2 (`@opencode/plugin`).

## 1. `/boost` (`src/pipeline.ts`)

Cocok untuk masalah **sulit/rumit** (bug konkurensi, optimasi algoritma, investigasi *root cause*, *refactoring* ketat):

1. **Phase 1 — Strategy & Routing**: Mengklasifikasikan tugas ke `coder` (`DeepCoder`) atau `investigate` (`DeepInvestigator`), dengan *fallback* heuristik.
2. **Phase 2 — Isolated Execution & Challenge**:
   - **Layer 0 Worker** mengerjakan implementasi/investigasi awal di *child session* terisolasi dan menghasilkan laporan jujur (*Verification Record* / *Remaining Questions & Gaps*).
   - **Improvement Worker #1..N** memahami `<original_task>` secara independen sebelum membaca `<prior_attempt>`, mencoba mematahkan hasil sebelumnya, memperbaiki celah, dan menguji ulang.
3. **Phase 3 — Orchestrator Spot-Check**: Memverifikasi hasil akhir (`VERDICT: PASS` / `FAIL`) dan memicu ronde perbaikan tambahan bila masih ada celah.

## 2. `/teamwork` (`src/teamwork.ts`)

Cocok untuk tugas **multi-peran** atau proyek dengan beberapa tahap dan gerbang audit:

- **Scoping Interview (`question` tool)**: Secara default, Orchestrator menanyakan 2–4 pertanyaan klarifikasi singkat lewat tool bawaan `question` sebelum mengirim worker (dapat dilewati dengan `--no-interview`).
- **Milestone Persistence (`ctx.storage`)**: Status milestone dan gate disimpan ke `teamwork:run:<runId>`.
- **`swe`**: Implementer → parallel Gate Reviewer + Critic → ronde QA/perbaikan.
- **`review`**: Tinjauan paralel (Reviewer + Critic) → Track Synthesizer.
- **`colosseum`**: Beberapa *contender* menghasilkan solusi kandidat secara independen → *Judge* membandingkan dan memilih/menggabungkan pendekatan terbaik.

## 3. `/swarm` (`src/swarm.ts`)

Cocok untuk tugas **luas** yang bisa dipecah ke beberapa *slice* independen:

- **Shared Message Board (`ctx.storage`)**: Setiap run membuat `boardId` (`swarm:board:<boardId>`); worker dan Synthesizer dapat saling membaca/mengirim pembaruan lewat `swarm_board_read` dan `swarm_board_post`.
- **Per-Worker Git Worktree (`--worktree`)**: Dengan flag `--worktree` (atau `useWorktree: true`), setiap worker berjalan di *git worktree* terisolasi melalui `ctx.worktree.create` dan otomatis dibersihkan di blok `finally`.
- **`fanout`**: Memecah tugas menjadi `N` *slice* independen, menjalankan `N` *worker* secara paralel (`Promise.allSettled`), lalu mensintesis hasil gabungan.
- **`pipeline`**: Menjalankan Stage 1 paralel → Stage 2 Verification & Critique → Stage 3 Synthesizer.

## Desain Model-Agnostic

- **Pewarisan model eksplisit**: `runIsolatedWorker()` membaca model aktif sesi induk via `ctx.session.get({ sessionID: parentID })` lalu meneruskannya secara eksplisit ke `ctx.session.create({ ..., model })` (kecuali user mengaturnya lewat `--model` atau opsi `model`), karena mengosongkan `model` di OpenCode akan jatuh ke model default global. Saat `--worktree` aktif, `parentID` dikosongkan dan `location: { directory }` diteruskan karena OpenCode mengabaikan `location` jika `parentID` diisi.
- **Isolasi & pembatalan bersih**: Setiap *worker* berjalan di *child session* terpisah dan memeriksa `AbortSignal` sebelum/sesudah pemanggilan agar pembatalan berjalan cepat dan konsisten.

## Struktur Kode Sumber

- [`src/index.ts`](../src/index.ts): Registrasi plugin (`Plugin.define`), slash command (`/boost`, `/teamwork`, `/swarm`), dan tool (`boost`, `teamwork`, `swarm`, `swarm_board_post`, `swarm_board_read`).
- [`src/pipeline.ts`](../src/pipeline.ts): Orkestrator `/boost` dan helper `runIsolatedWorker()`.
- [`src/teamwork.ts`](../src/teamwork.ts): Orkestrator `/teamwork`.
- [`src/swarm.ts`](../src/swarm.ts): Orkestrator `/swarm`.
- [`src/board.ts`](../src/board.ts): Helper `PluginStorage` untuk shared message board (`swarm:board:<boardId>`) dan persistensi milestone (`teamwork:run:<runId>`).
- [`src/prompts.ts`](../src/prompts.ts): Template prompt untuk seluruh peran *worker* dan *orchestrator*.
- [`src/parser.ts`](../src/parser.ts): Parser argumen CLI, `provider/model`, ekstraktor teks asisten, parser *slice* swarm, dan parser verdict.
