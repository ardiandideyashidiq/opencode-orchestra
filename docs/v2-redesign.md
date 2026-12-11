# Blueprint Redesign Arsitektur V2 (`opencode-orchestra`)

Dokumen rencana redesign arsitektur untuk mentransformasi `opencode-orchestra` dari batch-pipeline statis (V1) menjadi runtime orkestrasi multi-agen yang intuitif, aman, dan reaktif setara Antigravity (AGY) di atas OpenCode V2 — disusun dengan kerangka **5W+1H**.

---

## 1. What — Apa Tujuan Redesign V2?

Mengganti arsitektur V1 dengan 5 pilar perubahan terstruktur:
1. **Direct Slash-Command Dispatch:** Menghapus 2-hop indirection agar model tidak lagi bingung saat `/boost`, `/teamwork`, atau `/swarm` dipanggil di tengah session.
2. **Authoritative Single Verification:** Memangkas triple verification pada `/boost` menjadi satu pass verifikasi otoritatif berbasis `ctx.vcs` + `experimental.generate.decisions`.
3. **Reactive Swarm Control Plane:** Mengubah `/swarm` dari one-shot batch menjadi runtime persisten dengan dynamic roster (`spawn`, `status`, `kill`, `model`), multi-channel board yang akurat, dan reactive `@mention` wakeup via `ctx.session.synthetic`.
4. **Hardened Isolation & Worktree Lifecycle:** Menegakkan read-only via `ctx.permission.hook` / `ctx.tool.hook` dan melindungi editan `--worktree` hingga di-land/merge.
5. **High-Fidelity Context & Observability:** Menggabungkan konteks session + working-set file/diff, serta menambahkan `AbortController`, run registry (`orchestra_status`/`orchestra_cancel`), dan live progress (`toolCtx.progress` / `ctx.rpc`).

---

## 2. Why — Mengapa Perlu Redesign (Bukan Sekadar Patch)?

Audit 4 putaran membuktikan bahwa keluhan utama pengguna (model bingung di tengah session, `/boost` lambat namun dangkal, `/swarm` kaku, `--worktree` menghapus kode) berakar pada **keputusan arsitektur V1** (2-hop indirection, batch `Promise.allSettled`, module-level singleton, regex parsing). Menambal bug satu per satu tanpa merapikan arsitektur hanya akan menambah kompleksitas rapuh.

---

## 3. Who — Siapa yang Berperan dalam Arsitektur V2?

- **Coordinator LLM (Parent Session):** Tetap memegang kendali penuh atas percakapan dan keputusan tingkat tinggi; menerima primitives yang intuitif (bukan dipaksa copy-paste JSON directive).
- **Plugin Control Plane (`opencode-orchestra`):** Mengelola run registry (per-instance, bukan global singleton), reactive board routing, read-only enforcement, worktree lifecycle, dan event subscription.
- **Autonomous Workers (Child Sessions):** Bekerja dengan konteks terstruktur (working-set + diff), berkomunikasi lewat board multi-channel, dan bangun secara reaktif saat di-`@mention`.

---

## 4. Where — Di Mana Perubahan Arsitektur Akan Diterapkan?

| Prioritas | Target Modul | Perubahan Kunci |
| :--- | :--- | :--- |
| **P0 (Fix Kritis & UX)** | `src/index.ts`, `src/dispatch.ts`, `src/verify.ts`, `src/swarm.ts`, `src/board.ts`, `src/session-registry.ts` | Hapus 2-hop indirection untuk command bertask; hapus double/triple verification; **hindari penghapusan total `event.tools` (`tools: []`) pada `applyContextHook` agar tidak memicu deteksi external harness OpenCode**; sambungkan `registry: runRegistry`, `signal`, dan `onProgress` ke handler tool `boost`/`teamwork`/`swarm`; tambahkan `limit` ke `swarm_board_read` dan samakan default channel (`"main"` vs `"general"`); fix `verificationMode` untuk `auto`/`swe`; fix `--worktree` agar tidak `force: true` menghapus perubahan; sambungkan `markSwarmWorkerRead`; perbaiki `!p.to` broadcast & `parseVerificationOutput`. |
| **P1 (Reactive Swarm & Control Plane)** | `src/swarm.ts`, `src/swarm-control.ts`, `src/board.ts`, `src/index.ts`, `src/session-registry.ts`, `src/tui.ts` | Persist roster/title `swarm-control` ke `ctx.storage` (hilangkan in-memory loss); tambah daemon aktif `swarm_monitor`/`swarm_narrator`; perbaiki TUI sidebar untuk worker `--worktree` tanpa `parentID`; reactive `@mention` wakeup lewat `ctx.session.synthetic({ sessionID, resume: true })`; pindahkan state dari global singleton ke instance-scoped context. |
| **P2 (Context Fidelity, VCS & Structured Decisions)** | `src/context.ts`, `src/parser.ts`, `src/pipeline.ts`, `src/teamwork.ts` | Gabungkan `parentContext` + `additionalContext` (jangan saling menimpa); bangun working-set snapshot berbasis `ctx.vcs.diff()` + ringkasan tool calls; ganti regex rapuh (`hasReportUnresolvedGaps`, classifier) dengan `ctx.experimental.generate.decisions`; enforce read-only via `ctx.permission.hook("evaluate")` + blokir rekursi `boost`/`teamwork`/`swarm` pada child read-only. |

---

## 5. When — Kapan Setiap Fase Dikerjakan?

- **Fase 1 (P0 — Stabilitas & UX Mid-Session):** Dikerjakan pertama agar plugin langsung intuitif, aman, dan bebas bug data-loss (`--worktree`, board schema, 2-hop indirection, triple verification).
- **Fase 2 (P1 — Reactive Swarm & Observability):** Dikerjakan setelah P0 hijau di semua test (`bun run typecheck && bun run build && bun test`), memperkenalkan Swarm Control Plane reaktif dan cancellation/progress.
- **Fase 3 (P2 — AGY-Grade Intelligence & TUI):** Mengoptimalkan kualitas penalaran dengan working-set context, `ctx.vcs` ground-truth verification, structured decisions, dan panel `./tui` via `ctx.rpc`.

---

## 6. How — Bagaimana Alur Target V2 Bekerja?

```mermaid
flowchart TB
    U["User: /boost, /teamwork, /swarm"] --> CMD["command.execute\n(Direct Dispatch — tanpa 2-hop)"]
    CMD --> REG["Run Registry\n(AbortController + Progress + Instance State)"]
    REG --> CTRL["Control Plane\n(ctx.event.subscribe + ctx.vcs + permission.hook)"]
    CTRL --> W1["Worker A\n(Working-Set Context + Worktree)"]
    CTRL --> W2["Worker B\n(Waiting / Idle)"]
    W1 -- "swarm_board_post(@worker-b)" --> BOARD["Multi-Channel Board\n(ctx.storage)"]
    BOARD -- "synthetic({ sessionID: B, resume: true })" --> W2
    CTRL -- "1x Authoritative Verify (ctx.vcs)" --> VER["Verifier"]
    VER -- "synthetic({ sessionID: Parent, resume: true })" --> U
```

### Kriteria Selesai (Definition of Done V2)
1. Memanggil `/boost <task>` di tengah session panjang langsung mengeksekusi tanpa membingungkan model atau kehilangan konteks file yang sudah dibahas.
2. `/swarm` mendukung spawn/status/kill dinamis, multi-channel board, wakeup `@mention` nyata, dan `--worktree` yang aman di-land tanpa kehilangan editan.
3. Read-only worker tidak bisa menulis file maupun memicu rekursi orkestrasi, namun tetap bisa memverifikasi diff asli via `ctx.vcs`.
4. Seluruh suite `bun run typecheck && bun run build && bun test` lulus dengan test kontrak baru untuk setiap invariant V2.
