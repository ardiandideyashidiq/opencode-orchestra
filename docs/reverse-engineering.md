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

### D. Audit Terkini (Current State vs Binary `agy` & `opencode`)

Audit lanjutan dilakukan langsung terhadap kode saat ini (`src/`), binary `agy` (`/home/rd/.local/bin/agy`), dan binary `opencode` (`/home/rd/.bun/bin/opencode` via `SessionModelRequest.prepare`).

#### 1. Pesan di Main Window Sebelum Delegasi Subagent (`/boost`)
- **Di `agy` binary:** `/boost` (`slashcommands.defaultBoostPrompt`, `hooks.NewRemindPipelineCoordinatorRoleHook`) bersifat *model-facing* — main agent menerima prompt di main window dan memanggil `manage_subagents` sendiri, sehingga model sering menulis teks pengantar sebelum tool call delegasi.
- **Di `opencode-orchestra` (`src/index.ts`):**
  - `/boost <task>` dengan inline task (`src/index.ts:427-440`) langsung memanggil `launchBoost(...)` tanpa `ctx.session.prompt(...)` dan hanya mengirim `ctx.session.synthetic({ sessionID, resume: false, ... })` (menaruh pesan di inbox tanpa memulai LLM turn). Namun pesan `[Orchestra] Dispatched ${runID} directly...` tetap berada di inbox dan ikut terbawa saat completion turn (`resume: true`).
  - `/boost` tanpa inline task (`src/index.ts:442-450`), `/teamwork <task>` tanpa `--no-interview` (`src/index.ts:490-501`), maupun pemanggilan tool `boost` lewat chat biasa tetap menjalankan `ctx.session.prompt(...)` di main window; `dispatchDirective` dan `EMPTY_TASK_DIRECTIVE` belum melarang model menulis teks pengantar sebelum memanggil tool.
  - Pesan susulan user saat run aktif (`pendingRuns` di `src/session-registry.ts:352-356`) tetap memicu LLM turn dengan `tools: []` dan `WAIT_FOR_ORCHESTRA`, yang masih menghasilkan balasan teks di main window.

#### 2. Sinyal Wire-Level Pemicu Audit External Harness OpenCode
Dari `SessionModelRequest.prepare` di binary `opencode`, setiap request mengirim header (`x-opencode-session-id`, `x-opencode-parent-session-id`, `x-parent-session-id`, `x-session-affinity`, `x-opencode-project`, `x-opencode-client`) serta `system` + `tools`. Sinyal anomali dari `opencode-orchestra`:
1. **Penghapusan seluruh tool (`tools: []`) di `applyContextHook` (`src/session-registry.ts:342-408`):** Pada `ORCHESTRA_COMPLETION`, `pendingRuns`, dan batas `generatorInvocations`, seluruh `event.tools` dihapus (`tools: []`), sedangkan pada `coordinatorMeta.directive` seluruh native tools dihapus dan hanya menyisakan tool orkestrasi/`question`. Pola `system[0]` bawaan OpenCode dengan `tools` kosong/non-standar dan injeksi `[Orchestra ...]` menyerupai external harness yang memakai endpoint OpenCode sebagai raw LLM proxy.
2. **Hilangnya `parentID` pada worker `--worktree` (`src/pipeline.ts:130-134`, `src/swarm-control.ts:161-167`):** Karena OpenCode mengabaikan `location` bila `parentID` diisi, plugin menghapus `parentID` saat worktree aktif. Akibatnya header `x-opencode-parent-session-id` dan `x-parent-session-id` tidak dikirim dan `x-session-affinity` jatuh ke ID worker sendiri — membuat setiap worker tampak seperti top-level session terpisah.
3. **Fan-out & Double Verification:** Satu `/boost` default memicu `session.generate` + `L0` + `Improvement #1` + `Boost Orchestrator Verify #1` + `Boost Final Verifier`.

*(Catatan: Logika scoring server-side berada di server `opencode.ai`; poin di atas adalah sinyal wire-level yang teramati dari sisi client/plugin.)*

#### 3. Status Celah & Bug per Slash Command Saat Ini
- **`/boost` (`src/pipeline.ts`, `src/verify.ts`, `src/index.ts`):**
  - **Double Verification:** `runBoostPipeline` menjalankan `Boost Orchestrator Verify` (`src/pipeline.ts:346-356`), lalu `launchBoost` (`src/index.ts:305-314`) menjalankan lagi `verifyReportAutomatically` (`Boost Final Verifier`).
  - **Tool-path tidak terhubung ke `runRegistry`:** Tool `boost` (`src/index.ts:601-630`) memanggil `dispatchBackground` tanpa `registry: runRegistry`, `signal`, maupun `onProgress`.
  - **Cap statis & belum ada model tiering:** `registerWorkerTurnLimit(..., 40)` dan `registerExplorationBudget(..., 25)` hardcoded untuk semua task; belum ada per-role model tiering seperti `agy`.
- **`/teamwork` (`src/teamwork.ts`, `src/index.ts`):**
  - **Double Verification & 2-Hop Interview:** `launchTeamwork` (`src/index.ts:354-363`) dan tool `teamwork` (`src/index.ts:720-727`) tetap memanggil `verifyReportAutomatically`; tanpa `--no-interview`, `/teamwork <task>` memaksa main agent berjalan dengan `allowedTools: ["question"]`.
  - **Tool-path tidak terhubung ke `runRegistry`:** Tool `teamwork` (`src/index.ts:699-728`) tidak mengirim `registry: runRegistry`, `signal`, atau `onProgress`.
  - **Track/Role `agy` yang belum lengkap:** `swe` sudah merupakan 4-role loop (`Implementer` → `Gate Reviewer` & `Critic` → `QA Fix Loop`, bukan alias ke `swe_light`), namun role lanjutan belum ada: `document_review` baru 1 worker (belum ada `teamwork_outliner`, `teamwork_documentsentinel`, `group_orchestrator@document_review`), `discover` belum punya `duo_discover_clarifier`/`duo_discover_evaluator`/`critic_orchestrator`, `colosseum` belum punya `proof_writer@colosseum_simplify`/`gate_aggregator@colosseum_simplify`, serta `swe_team`/`external` belum punya `teamwork_test_writer`/`teamwork_formalizer`/`teamwork_spec_miner`/`sentinel@external`.
- **`/swarm` (`src/swarm.ts`, `src/swarm-control.ts`, `src/skills.ts`, `src/tui.ts`):**
  - **Dual split implementation:** Slash command `/swarm` menjalankan batch one-shot `runSwarmPipeline` (`src/index.ts:515`), terpisah dari dynamic control plane (`swarm_spawn`, `swarm_status`, `swarm_kill`, `swarm_model`, `swarm_channel`, `swarm_title`).
  - **In-memory roster loss:** `boards` dan `titles` di `createSwarmControlPlane` (`src/swarm-control.ts:113-114`) hanya disimpan di memori (hilang saat reload/restart).
  - **Schema mismatch `swarm_board_read`:** Skill `swarm-narrator` (`src/skills.ts:85`) menginstruksikan `limit`, tetapi definisi tool `swarm_board_read` (`src/index.ts:873-900`) memakai `additionalProperties: false` tanpa field `limit`.
  - **Channel default tidak konsisten:** `swarm_board_post` memakai default `"general"` (`src/index.ts:836`), sedangkan `swarm_spawn` (`src/swarm-control.ts:171`) dan `swarm_channel` memakai `"main"`.
  - **Worktree & TUI sidebar:** `runSwarmPipeline` hanya menulis path worktree ke output teks; `swarmControl.kill` langsung `remove({ force: true })` tanpa merge; Stage 2 & Synthesizer berjalan di workspace parent; penghapusan `parentID` pada worker worktree membuat filter `session?.parentID === parentID` di `src/tui.ts:35-36` melewatkan worker worktree dari sidebar.
  - **Belum ada daemon aktif `swarm_monitor`/`swarm_narrator`/`swarm_sizing` maupun `swarm_view` pane:** baru tersedia skill markdown pasif (`src/skills.ts`) dan sidebar `Boost` generik (`src/tui.ts`).
  - **Tool-path tidak terhubung ke `runRegistry`:** Tool `swarm` (`src/index.ts:787-809`) tidak mengirim `registry: runRegistry`, `signal`, atau `onProgress`.

---

## 5. When — Kapan Batasan Berasal dari OpenCode V2 vs Desain Plugin?

- **Limitasi asli OpenCode V2:** Tidak ada native sleeping-agent scheduler bawaan, tidak ada native Swarm Overview UI pane, dan `session.fork` tidak diekspos pada `PluginContext["session"]`.
- **Kesalahan desain plugin (bisa diperbaiki penuh):** 2-hop indirection, penghapusan worktree di `finally`, schema mismatch board, triple verification, read-only leak, context loss, dan ketiadaan cancellation/progress.

---

## 6. How — Bagaimana Tindak Lanjut dari Audit Ini?

Seluruh temuan di atas dipetakan ke dua dokumen pendamping:
1. **[Referensi API OpenCode V2](opencode-v2-api.md)** — Memetakan primitives asli `@opencode/plugin@^2.4.3` yang sebelumnya belum dimanfaatkan.
2. **[Blueprint Redesign Arsitektur V2](v2-redesign.md)** — Rencana implementasi bertahap (P0 → P1 → P2) untuk menutup seluruh celah parity ini.
