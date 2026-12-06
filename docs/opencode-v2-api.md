# Referensi API OpenCode V2 (`@opencode/plugin@^2.4.3`)

Dokumen *ground-truth* hasil inspeksi definisi tipe lokal (`node_modules/@opencode/plugin/dist/promise/*.d.ts`, `@opencode/client`, `@opencode/schema`) untuk memetakan seluruh primitives yang tersedia bagi `opencode-orchestra` — disusun dengan kerangka **5W+1H**.

---

## 1. What — Apa Saja Domain pada `PluginContext` (`ctx`)?

`PluginContext` pada `@opencode/plugin@^2.4.3` menyediakan 20+ domain:
- **Sudah dipakai V1:** `command`, `tool`, `session`, `storage`, `worktree`, `location`.
- **Belum dimanfaatkan (peluang besar V2):**
  - `experimental.generate` (`text`, `image`, `decisions`)
  - `session.instructions.entry` (`list`, `put`, `remove`)
  - `session.generate`
  - `event.subscribe`
  - `vcs` (`status`, `diff`, `branch.list`, `base`)
  - `permission` (`hook("evaluate")`, `assert`)
  - `tool.hook` (`execute.before`, `execute.after`)
  - `rpc` (ditambah export `./tui` yang sudah ada di `package.json`)
  - `agent.transform`, `experimental.artifact`, `experimental.automation`

---

## 2. Why — Mengapa Peta Ground-Truth Ini Penting?

Banyak kelemahan `opencode-orchestra` V1 muncul karena berasumsi OpenCode V2 terlalu terbatas, padahal SDK-nya sudah menyediakan primitives untuk:
- Eksekusi slash command langsung tanpa 2-hop LLM indirection.
- Steering & wakeup session reaktif (`synthetic({ delivery: "steer" | "queue", resume })`).
- Klasifikasi & verdict terstruktur tanpa regex (`experimental.generate.decisions`).
- Akses git diff asli tanpa butuh tool shell (`ctx.vcs`).
- Intersepsi permission & tool secara deterministik (`permission.hook`, `tool.hook`).

---

## 3. Who — Siapa Pengguna Utama Setiap Domain API?

| Domain API | Konsumen di `opencode-orchestra` V2 |
| :--- | :--- |
| `ctx.command` + `ctx.session.synthetic` | Direct slash-command dispatcher (menghapus 2-hop indirection). |
| `ctx.session.instructions.entry` | Coordinator & worker persistent instructions (menggantikan `coordinatorSessions` Map). |
| `ctx.experimental.generate.decisions` / `ctx.session.generate` | Classifier mode/track & verdict checker terstruktur (menggantikan regex rapuh). |
| `ctx.vcs` | Verifier, Reviewer, Auditor read-only, dan Worktree Landing Coordinator. |
| `ctx.event.subscribe` | Swarm reactive board router, progress aggregator, dan stall detector. |
| `ctx.permission.hook("evaluate")` + `ctx.tool.hook("execute.before")` | Penegakan isolasi read-only yang aman & anti-rekursi. |
| `ctx.rpc` + `./tui` | Panel TUI/GUI live untuk Swarm Board & status run. |

---

## 4. Where — Di Mana Detail Kontrak API Kunci Berada?

### A. `ctx.command` (`command.d.ts`)
- `execute(input: CommandInvocation): Promise<void>` menerima `{ sessionID, prompt, delivery }`.
- Fungsi ini adalah async TypeScript bebas: plugin **bisa langsung menjalankan background pipeline** tanpa memaksa LLM memanggil tool di turn berikutnya.

### B. `ctx.session` (`session.d.ts`)
- **Method utama:** `list`, `create`, `get`, `remove`, `switchAgent`, `switchModel`, `prompt`, `generate`, `command`, `compact`, `synthetic`, `interrupt`, `update`, `move`, `context`, `wait`, `instructions.entry.{list, put, remove}`.
- **`synthetic`:** `{ sessionID, text, delivery?: "steer" | "queue", resume?: boolean }` — mendukung *steer* turn aktif maupun membangunkan session yang sedang idle.
- **Semua `session.hook` yang tersedia:** `"fork"`, `"prompt"`, `"context"`, `"compaction"`, `"generate"`, `"title"`, `"experimental.model.resolve"`, `"model.request"`, `"http.request"`, `"http.response"`, `"experimental.ws.*"`, `"retry"`, `"experimental.idle"`.
- **Limitasi asli SDK:** `session.fork`, `session.diff`, `session.inbox`, `session.revert`, `session.form`, `session.background` ada di `OpenCodeClient` internal tetapi **tidak diekspos** pada `PluginContext["session"]`.

### C. `ctx.tool` (`tool.d.ts`, `schema/tool.d.ts`)
- `ToolContext` pada `execute(input, toolCtx)` menyediakan: `sessionID`, `agent`, `messageID`, `id`, `signal` (`AbortSignal` kooperatif), `progress(metadata)` (live progress update), dan `tool.call(name, input)`.
- `ctx.tool.hook` mendukung `"execute.before"` (mutable `tool`, `input`) dan `"execute.after"` (mutable `result`/`error`).

### D. `ctx.worktree` & `ctx.storage`
- `ctx.worktree`: `list`, `create({ projectID, from?, branch?, directory?, name? })`, `remove({ projectID, directory, force })`, `refresh`, `transform`.
- `ctx.storage`: `get`, `set`, `remove`, `scan({ prefix, after?, limit? })`.

---

## 5. When — Kapan Harus Menggunakan `session.generate` vs `session.create`?

- Gunakan **`ctx.experimental.generate.decisions` / `ctx.session.generate`** untuk tugas klasifikasi, routing, ekstraksi verdict, atau evaluasi gap — cepat, murah, tidak membuat child session baru, dan tidak mengotori transcript.
- Gunakan **`ctx.session.create`** hanya untuk worker otonom yang benar-benar perlu memanggil tool (membaca/mengedit file, menjalankan tes, atau berinteraksi di Swarm Board).

---

## 6. How — Bagaimana Memanfaatkan API Ini untuk Menutup Limitasi `session.fork`?

Karena `session.fork` tidak diekspos di `PluginContext["session"]`, kemampuan *fork* worker (seperti di AGY) dapat disimulasikan secara bersih dengan:
1. Membaca riwayat session sumber via `ctx.session.context({ sessionID })` + diff workspace via `ctx.vcs.diff()`.
2. Menyusun **Structured Working-Set Snapshot** (keputusan utama, file yang disentuh, ringkasan tool output penting, dan git diff ringkas) menggunakan `ctx.session.generate`.
3. Menyuntikkan snapshot tersebut ke child session baru melalui `ctx.session.instructions.entry.put(...)`.
