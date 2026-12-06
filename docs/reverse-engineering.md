# Reverse Engineering & Audit Parity: `opencode-orchestra` vs Antigravity (AGY)

Dokumen ini merangkum metodologi reverse engineering (RE) terhadap fitur orkestrasi Antigravity (AGY) serta hasil **audit kritis 4 putaran** yang memetakan seluruh celah parity, bug implementasi, dan perbedaan arsitektur antara `opencode-orchestra` V1 dan AGY native — disusun dengan kerangka **5W+1H**.

---

## 1. What — Apa yang Dibandingkan?

Perbandingan dilakukan pada tiga fitur orkestrasi utama dan sistem pendukungnya:
1. **`/boost`** — Deep reasoning, iterasi perbaikan, dan verifikasi.
2. **`/teamwork`** — Tim multi-peran (`swe`, `review`, `audit`, `discover`, `colosseum`) dan mekanisme gate/interview.
3. **`/swarm` & Shared Message Board** — Eksekusi paralel, lifecycle worker, komunikasi antar-agen (`@mention`, channel), stall detection, dan isolasi worktree.
4. **Pengalaman Mid-Session (UX/DX)** — Kejelasan interaksi saat command dipanggil di tengah percakapan panjang.

---

## 2. Why — Mengapa `opencode-orchestra` V1 Terasa Kalah Intuitif Dibanding AGY?

Perbedaan filosofis paling mendasar:
- **Di AGY native:** **LLM adalah orkestratornya**, sedangkan runtime menyediakan primitives reaktif yang kuat (spawn dinamis, messaging dua arah, persistent board, wakeup saat `@mention`, konteks utuh, worktree yang di-land sebelum dihapus).
- **Di `opencode-orchestra` V1:** **Kode TypeScript memaksa menjadi orkestrator statis**, sementara LLM hanya diminta mengisi template pipeline kaku dan dipaksa melewati *2-hop indirection* saat slash command dipanggil.

---

## 3. Who — Siapa yang Terdampak oleh Celah Parity Ini?

- **Pengguna di tengah session panjang:** Mengalami model yang bingung, menjawab inline meski dipanggil `/boost`, atau kehilangan konteks file/tool-output yang sudah dibaca sebelumnya.
- **Worker paralel di `/swarm`:** Mengalami schema validation error saat mengikuti prompt board-nya sendiri, atau kehilangan seluruh hasil editan saat memakai `--worktree`.
- **Reviewer / Verifier:** Diminta memverifikasi `git diff` dan hasil test padahal tool shell sudah dicabut (atau sebaliknya, `verifyReportAutomatically` tidak read-only sama sekali).

---

## 4. Where — Di Mana Letak Celah & Bug Utama di Kode Saat Ini?

### A. Penyebab Kebingungan Model Mid-Session
1. **2-Hop Indirection** (`src/index.ts`, `src/session-registry.ts`): `command.transform` → `session.prompt` → injeksi hidden directive di `session.hook("context")` → berharap model copy-paste JSON ke tool → return ack 1 baris → `synthetic({ resume: true })` nanti.
2. **Triple Verification pada `/boost`** (`src/pipeline.ts`, `src/verify.ts`, `src/dispatch.ts`): Menjalankan `Boost Orchestrator Verify` + `verifyReportAutomatically` (yang membuang field `answer`-nya di `src/index.ts`) + memaksa parent menjalankan `FINAL EVIDENCE CHECK` untuk ketiga kalinya.
3. **TTL & Idle Leak pada `coordinatorSessions`** (`src/session-registry.ts`): Directive `/teamwork` tidak dibersihkan saat idle (`maxInjections: 8`, `ttlMs: 10 min`), sehingga bisa membocorkan instruksi ke topik baru atau hangus diam-diam saat user lambat menjawab.

### B. Celah `/swarm` & Shared Message Board
| Kemampuan | AGY Native `/swarm` | `opencode-orchestra` V1 |
| :--- | :--- | :--- |
| **Model Eksekusi** | Event-driven & persisten; worker tidur (`waiting`, 0 token) sampai di-`@mention`. | One-shot batch `Promise.allSettled` (`Planner` → `N workers` → `Synthesizer`). |
| **Lifecycle Roster** | Dinamis: `add`, `status`, `model` switch, `kill`, `fork`, sharding `tasks[]`/`n`, helper spawning. | Statis: fixed `2..6` worker saat awal. Tidak ada `add`/`kill`/`status`/`fork`. |
| **Board & Routing** | Multi-channel nyata, wakeup pub/sub, `swarm_monitor` anti-stall. | `markSwarmWorkerRead` dead code; `!p.to` menimpa `@mention` jadi broadcast; `channel`/`workerId` tidak ada di schema tool (`additionalProperties: false`). |
| **Worktree** | Persisten sampai di-land/merge oleh coordinator sebelum `kill`. | `finally` langsung `force: true` remove worktree (menghapus editan); Stage 2 & Synthesizer membaca workspace utama, bukan worktree Stage 1. |

### C. Bug Keamanan, Konteks, & Parsing
- **Read-only bocor:** `verifyReportAutomatically` (`src/verify.ts`) tidak memanggil `registerReadOnlySession()`; blocklist read-only (`src/session-registry.ts`) hanya mencocokkan 12 nama lowercase dan tidak memblokir `boost`/`teamwork`/`swarm` (celah rekursi/eskalasi).
- **Context loss:** `extractConversationContext` (`src/context.ts`) membuang semua tool output, memotong di 4000 karakter, hanya memindai 12 pesan terakhir (bisa 0 turn di session tool-heavy), dan dilewati total jika `additionalContext` diisi.
- **Verifier & Parser bugs:** `verificationMode()` memetakan `auto` dan `swe` ke `"generic"` (bukan `"coder"`); `parseVerificationOutput` memotong `ANSWER:` pada baris berawalan `NOTE:`/`HTTP:`/`TODO:`; `normalized.includes("swe")` di `src/parser.ts` cocok dengan kata `"answer"`; `hasReportUnresolvedGaps` sering false-positive pada kalimat negasi seperti `"No Critical or Blocking issues found"`.
- **Concurrency & Lifecycle:** Tidak ada `AbortController` / run registry / `onProgress` wiring di `dispatchBackground`; race condition di `experimental.idle` menaikkan `lastSeenSeq` sebelum `synthetic()` sukses; singleton module-level di `session-registry.ts` rentan tabrakan saat reload.

---

## 5. When — Kapan Batasan Berasal dari OpenCode V2 vs Desain Plugin?

- **Limitasi asli OpenCode V2:** Tidak ada native sleeping-agent scheduler bawaan, tidak ada native Swarm Overview UI pane, dan `session.fork` tidak diekspos pada `PluginContext["session"]`.
- **Kesalahan desain plugin (bisa diperbaiki penuh):** 2-hop indirection, penghapusan worktree di `finally`, schema mismatch board, triple verification, read-only leak, context loss, dan ketiadaan cancellation/progress.

---

## 6. How — Bagaimana Tindak Lanjut dari Audit Ini?

Seluruh temuan di atas dipetakan ke dua dokumen pendamping:
1. **[Referensi API OpenCode V2](opencode-v2-api.md)** — Memetakan primitives asli `@opencode/plugin@^2.4.3` yang sebelumnya belum dimanfaatkan.
2. **[Blueprint Redesign Arsitektur V2](v2-redesign.md)** — Rencana implementasi bertahap (P0 → P1 → P2) untuk menutup seluruh celah parity ini.
