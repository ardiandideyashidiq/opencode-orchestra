# Arsitektur & Cara Kerja (`opencode-orchestra` V1)

Dokumen ini menjelaskan arsitektur aktual `opencode-orchestra` saat ini (V1) menggunakan kerangka **5W+1H**, termasuk batasan yang sudah teridentifikasi untuk perbaikan di [Blueprint Redesign V2](v2-redesign.md).

---

## 1. What — Apa Arsitektur `opencode-orchestra` V1?

`opencode-orchestra` adalah plugin OpenCode V2 (`Plugin.define({ id: "opencode.orchestra" })`) yang mendaftarkan:
- **3 Slash Command** (`boost`, `teamwork`, `swarm`) via `ctx.command.transform`.
- **7 Tool** (`boost`, `teamwork`, `swarm`, `swarm_board_post`, `swarm_board_read`, `swarm_board_head`, `swarm_wait_check`) via `ctx.tool.transform`.
- **2 Session Hook** (`context`, `experimental.idle`) via `ctx.session.hook`.

Secara desain, V1 bekerja sebagai **orkestrator pipeline berbasis TypeScript** yang membuat *child session* terisolasi (`ctx.session.create`), mengirim prompt terstruktur (`ctx.session.prompt`), menunggu selesai (`ctx.session.wait`), lalu mengembalikan hasil ke *parent session* via `ctx.session.synthetic({ resume: true })`.

```mermaid
flowchart LR
    U["User: /boost, /teamwork, /swarm"] --> CMD["command.transform\n(parse flags + simpan directive)"]
    CMD --> P["ctx.session.prompt\n(kirim teks command)"]
    P --> HOOK["session.hook('context')\n(injeksi directive tersembunyi)"]
    HOOK --> LLM["Coordinator LLM\n(memanggil tool)"]
    LLM --> BG["dispatchBackground()\n(return ack cepat)"]
    BG --> PIPE["Child Sessions\n(Worker -> Verifier)"]
    PIPE --> SYN["ctx.session.synthetic\n(resume: true + untrusted report)"]
    SYN --> LLM
```

---

## 2. Why — Mengapa Desain Ini Dibuat Seperti Ini?

- **Model-agnostic:** Semua prompt dan alur orkestrasi tidak mengunci provider/model tertentu; *child session* secara eksplisit mewarisi `parent.model` melalui `sessionClient.get({ sessionID: parentID })` (karena OpenCode V2 jatuh ke global default jika `model` dikosongkan).
- **Isolasi konteks worker:** Setiap worker berjalan di session terpisah agar *context window* parent tidak penuh oleh proses eksplorasi atau percobaan perbaikan.
- **Anti-halusinasi:** Laporan worker dibungkus `<untrusted_worker_report>` dan melewati tahap verifikasi sebelum disajikan ke pengguna.

---

## 3. Who — Siapa Komponen & Modul Utama?

| Modul | Peran |
| :--- | :--- |
| [`src/index.ts`](../src/index.ts) | Entrypoint plugin: registrasi command, tool, hook, dan `Cleanup` handler. |
| [`src/dispatch.ts`](../src/dispatch.ts) | Eksekusi background non-blocking (`dispatchBackground`) dan pembentukan pesan completion. |
| [`src/pipeline.ts`](../src/pipeline.ts) | Pipeline `/boost` (3 fase) dan helper bersama `runIsolatedWorker()`. |
| [`src/teamwork.ts`](../src/teamwork.ts) | Pipeline `/teamwork` untuk 5 track (`swe`, `review`, `audit`, `discover`, `colosseum`) + persistensi milestone. |
| [`src/swarm.ts`](../src/swarm.ts) | Pipeline `/swarm` (`fanout` / `pipeline`), pembagian slice, dan dukungan `--worktree`. |
| [`src/board.ts`](../src/board.ts) | Shared message board berbasis `ctx.storage` (`swarm:board:<boardId>`) & state teamwork (`teamwork:run:<runId>`). |
| [`src/verify.ts`](../src/verify.ts) | Verifier independen (`verifyReportAutomatically`) yang dijalankan sebelum hasil dikirim ke parent. |
| [`src/context.ts`](../src/context.ts) | Ekstraksi konteks percakapan sebelumnya (`extractConversationContext`) dan deteksi gap (`hasReportUnresolvedGaps`). |
| [`src/session-registry.ts`](../src/session-registry.ts) | Registry runtime: read-only tool stripping, coordinator directive injection, dan park-guard `experimental.idle`. |
| [`src/parser.ts`](../src/parser.ts) | Parser flag CLI, `provider/model`, ekstraksi pesan asisten, parser slice/verdict, dan klasifikasi heuristik. |
| [`src/prompts.ts`](../src/prompts.ts) | Template prompt untuk `/boost` (`DeepCoder`, `DeepInvestigator`, `ImprovementWorker`, `OrchestratorVerify`). |

---

## 4. Where — Di Mana State & Isolasi Dijalankan?

- **Session State:** Disimpan in-memory pada module-level `Map`/`Set` di `src/session-registry.ts` (`readOnlySessions`, `swarmWorkerSessions`, `coordinatorSessions`).
- **Board & Milestone:** Disimpan di `ctx.storage` dengan prefix `swarm:board:<boardId>` dan `teamwork:run:<runId>` (error storage diperlakukan non-fatal).
- **Worktree Isolation (`--worktree`):** Dibuat lewat `ctx.worktree.create({ projectID })`. Karena OpenCode V2 mengabaikan `location` saat `parentID` diisi, `runIsolatedWorker()` menghilangkan `parentID` dan mengirim `location: { directory }` sambil tetap meneruskan `effectiveModel`.

---

## 5. When — Kapan Setiap Pipeline Dijalankan?

### `/boost`
1. **Fase 1 (Classify + L0):** Mengklasifikasikan tugas ke `coder` atau `investigate`, lalu menjalankan `DeepCoder` atau `DeepInvestigator`.
2. **Fase 2 (Improvement Loop):** Menjalankan `ImprovementWorker` (default 1 ronde) untuk mengaudit dan memperbaiki hasil L0.
3. **Fase 3 (Verification):** Menjalankan `Orchestrator Verify`, diikuti `verifyReportAutomatically` di layer dispatch, lalu mengembalikan laporan ke parent session.

### `/teamwork`
Memiliki 5 track yang dipilih via flag atau klasifikasi otomatis:
- **`swe`**: Implementer → Gate (Reviewer + Critic) → QA Fix Loop (hingga `maxQaRounds`) dengan cumulative open-issues ledger.
- **`review`**: Reviewer + Critic paralel → Synthesizer.
- **`audit`**: Forensic Auditor + Victory Auditor paralel → Synthesizer.
- **`discover`**: Dua Researcher paralel dengan sudut pandang berbeda → Curator.
- **`colosseum`**: N Competitor (default 2) → Judge + Proof Verifier.

### `/swarm`
Memiliki 2 mode:
- **`fanout`**: Planner memecah tugas menjadi `2..6` slice → N worker berjalan paralel (`Promise.allSettled`) → Synthesizer.
- **`pipeline`**: Planner → Stage 1 (N worker paralel) → Stage 2 (Critique + Sentinel) → Synthesizer.

---

## 6. How — Bagaimana Batasan Aktual V1 Bekerja (Transparansi)

Audit arsitektur menemukan beberapa batasan nyata pada V1 yang sedang ditargetkan untuk redesign V2:
- **Indirection 2-hop** pada slash command membuat model kadang bingung di tengah session.
- **Triple verification** pada `/boost` menambah latensi & biaya token.
- **Swarm V1 adalah batch one-shot**, bukan runtime worker persisten/reaktif; `--worktree` saat ini menghapus worktree di `finally` sebelum di-merge, dan schema `swarm_board_post`/`swarm_board_read` belum mengekspos `channel`/`workerId`.
- **Context extraction** hanya mengambil 6 turn teks terakhir (maks 4000 karakter) tanpa tool output, dan dilewati jika `additionalContext` diisi.

Rincian lengkap setiap temuan ada di [Reverse Engineering & Audit Parity AGY](reverse-engineering.md) dan solusinya di [Blueprint Redesign V2](v2-redesign.md).
