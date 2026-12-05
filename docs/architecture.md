# Arsitektur & Cara Kerja

`opencode-orchestra` mengadaptasi tiga pola orkestrasi multi-agen (`owl` / `/boost`, `/teamwork`, dan `/swarm`) ke dalam API OpenCode V2 (`@opencode/plugin`).

## 1. `/boost` (`src/pipeline.ts`)

Cocok untuk masalah **sulit/rumit** (bug konkurensi, optimasi algoritma, investigasi *root cause*, *refactoring* ketat):

1. **Phase 1 — Strategy & Routing**: Mengklasifikasikan tugas ke `coder` (`DeepCoder`) atau `investigate` (`DeepInvestigator`), dengan *fallback* heuristik.
2. **Phase 2 — Isolated Execution & Challenge**:
   - **Layer 0 Worker** mengerjakan implementasi/investigasi awal di *child session* terisolasi dan menghasilkan laporan jujur (*Verification Record* / *Remaining Questions & Gaps*).
   - **Improvement Worker #1..N** memahami `<original_task>` secara independen sebelum membaca `<prior_attempt>`, mencoba mematahkan hasil sebelumnya, memperbaiki celah, dan menguji ulang. Loop mendukung *adaptive early-stop* bila laporan tidak lagi memiliki celah terbuka (`hasReportUnresolvedGaps`).
3. **Phase 3 — Orchestrator Spot-Check**: Memverifikasi hasil akhir (`VERDICT: PASS` / `FAIL`) dan memicu ronde perbaikan tambahan bila masih ada celah.

## 2. `/teamwork` (`src/teamwork.ts`)

Cocok untuk tugas **multi-peran** atau proyek dengan beberapa tahap dan gerbang audit:

- **Scoping Interview (`question` tool)**: Secara default, Orchestrator menanyakan 2–4 pertanyaan klarifikasi singkat lewat tool bawaan `question` sebelum mengirim worker (dapat dilewati dengan `--no-interview` atau prefix `[skip-interview]`).
- **Milestone Persistence (`ctx.storage`)**: Status milestone dan gate disimpan ke `teamwork:run:<runId>`.
- **Sibling Lifecycle**: Semua track paralel menggunakan `Promise.allSettled` agar tidak ada *worker* saudara yang *orphaned* saat salah satu gagal.
- **`swe`**: Implementer → parallel Gate Reviewer + Critic → ronde QA/perbaikan dengan *cumulative open-issues ledger*.
- **`review`**: Tinjauan paralel (Reviewer + Critic, read-only) → Track Synthesizer.
- **`colosseum`**: Beberapa *contender* menghasilkan solusi kandidat secara independen → independent `Verifier` (*empirical fact-checker*) → *Teamwork Judge* membandingkan dan memilih/menggabungkan pendekatan terbaik.
- **`audit`**: Auditor paralel (read-only) untuk keamanan, kebenaran, dan *edge case* → Audit Synthesizer.
- **`discover`**: Investigator paralel (read-only) untuk eksplorasi dan *root cause* → Discovery Synthesizer.

## 3. `/swarm` (`src/swarm.ts`)

Cocok untuk tugas **luas** yang bisa dipecah ke beberapa *slice* independen:

- **Multi-Channel Shared Message Board (`ctx.storage`)**: Setiap run membuat `boardId` (disimpan sebagai `swarm:board:<boardId>`); worker dan Synthesizer dapat saling membaca/mengirim pembaruan antar-channel dengan `@mention` routing lewat `swarm_board_head`, `swarm_board_read`, `swarm_board_post`, dan `swarm_wait_check`.
- **Idle Park-Guard (`experimental.idle`)**: Hook `experimental.idle` mendeteksi pesan peer yang belum dibaca saat worker hendak berhenti dan membangunkan worker secara reaktif.
- **Per-Worker Git Worktree (`--worktree`)**: Dengan flag `--worktree` (atau `useWorktree: true`), setiap worker berjalan di *git worktree* terisolasi melalui `ctx.worktree.create` dan otomatis dibersihkan di blok `finally` (dengan catatan fallback di blackboard bila `projectID` tidak tersedia).
- **`fanout`**: Memecah tugas menjadi `N` *slice* independen, menjalankan `N` *worker* secara paralel (`Promise.allSettled`), lalu mensintesis hasil gabungan.
- **`pipeline`**: Menjalankan Stage 1 paralel → Stage 2 **Verification & Critique + Sentinel & Gap Audit** secara paralel (read-only) → Stage 3 Synthesizer.

## Desain Model-Agnostic & Runtime Hooks

- **Pewarisan model eksplisit**: `runIsolatedWorker()` membaca model aktif sesi induk via `ctx.session.get({ sessionID: parentID })` lalu meneruskannya secara eksplisit ke `ctx.session.create({ ..., model })` (kecuali user mengaturnya lewat `--model` atau opsi `model`), karena mengosongkan `model` di OpenCode akan jatuh ke model default global. Saat `--worktree` aktif, `parentID` dikosongkan dan `location: { directory }` diteruskan karena OpenCode mengabaikan `location` jika `parentID` diisi.
- **Read-Only Enforcement, Coordinator Reminder & Board Head (`session.hook`)**: Hook `context` menghapus tool tulis & eksekusi shell pada sesi read-only, menyuntikkan pengingat peran Orchestrator secara terbatas (TTL + batas injeksi + pembersihan saat idle) agar sesi tidak *drift* atau *leak*, serta menyuntikkan status head board Swarm terbaru ke sesi worker aktif.
- **Isolasi, abort safety & cleanup**: Setiap *worker* berjalan di *child session* terpisah, meredam *unhandled rejection* saat `AbortSignal` membatalkan `session.wait`, dan `plugin.setup()` mengembalikan fungsi `Cleanup` yang membuang seluruh `Registration` dan mereset `src/session-registry.ts`.

## Struktur Kode Sumber

- [`src/index.ts`](../src/index.ts): Registrasi plugin (`Plugin.define`), slash command (`/boost`, `/teamwork`, `/swarm`), tool (`boost`, `teamwork`, `swarm`, `swarm_board_head`, `swarm_board_post`, `swarm_board_read`, `swarm_wait_check`), session hooks (`context`, `experimental.idle`), dan `Cleanup` handler.
- [`src/pipeline.ts`](../src/pipeline.ts): Orkestrator `/boost` dan helper `runIsolatedWorker()`.
- [`src/teamwork.ts`](../src/teamwork.ts): Orkestrator `/teamwork` (`swe`, `review`, `colosseum`, `audit`, `discover`).
- [`src/swarm.ts`](../src/swarm.ts): Orkestrator `/swarm` (`fanout`, `pipeline`).
- [`src/board.ts`](../src/board.ts): Helper `PluginStorage` untuk multi-channel message board (`swarm:board:<boardId>`) dan persistensi milestone (`teamwork:run:<runId>`).
- [`src/context.ts`](../src/context.ts): Ekstraksi konteks percakapan sebelumnya (tanpa membocorkan prompt Orchestrator aktif) dan `hasReportUnresolvedGaps()`.
- [`src/session-registry.ts`](../src/session-registry.ts): Registry sesi runtime untuk read-only tool stripping, coordinator role reminder, serta Swarm read-cursor & idle park-guard.
- [`src/prompts.ts`](../src/prompts.ts): Template prompt untuk seluruh peran *worker* dan *orchestrator*.
- [`src/parser.ts`](../src/parser.ts): Parser argumen CLI, `provider/model`, ekstraktor teks asisten, parser *slice* swarm, parser verdict, dan `heuristicClassifyTeamwork`.
