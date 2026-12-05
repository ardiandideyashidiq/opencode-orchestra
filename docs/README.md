# Dokumentasi `opencode-orchestra`

`opencode-orchestra` adalah plugin OpenCode yang menyediakan tiga *pipeline* orkestrasi multi-agen secara **model-agnostic** (bekerja dengan model apa pun yang aktif di OpenCode):

- **`/boost`** (`boost` tool) — Penalaran mendalam iteratif (`DeepCoder` / `DeepInvestigator` → `ImprovementWorker` → *Orchestrator Spot-Check*).
- **`/teamwork`** (`teamwork` tool) — Orkestrasi proyek multi-peran (`swe`, `review`, `audit`, `discover`, `colosseum`) dengan gerbang *QA/audit* dan verifikasi independen.
- **`/swarm`** (`swarm` tool) — Eksekusi *worker* paralel (`fanout` / `pipeline`) untuk memecah tugas luas menjadi beberapa *slice* independen lalu mensintesis dan memverifikasinya.

## Daftar Isi

- [Arsitektur & Cara Kerja](architecture.md) — Penjelasan alur `/boost`, `/teamwork`, dan `/swarm`, desain model-agnostic, serta struktur kode sumber.
- [Konfigurasi & Penggunaan](configuration.md) — Instalasi paket npm `opencode-orchestra@latest`, seluruh opsi konfigurasi (di `opencode.jsonc` milik sendiri), flag slash command, serta skema tool.
- [Catatan Reverse Engineering](reverse-engineering.md) — Metodologi RE pada binary `agy`, ekstraksi prompt `owl`/`DeepCoder`/`DeepInvestigator`, dan adaptasinya ke OpenCode V2.

## Kontribusi & Pengembangan Lokal

Rincian entrypoint sumber, invariant OpenCode V2, dan daftar tes ada di [`AGENTS.md`](../AGENTS.md). Ringkasnya:

- Clone repo lalu jalankan `bun install && bun run build` untuk mengompilasi `src/` menjadi `dist/` lewat `tsc`.
- Repo ini tidak menyimpan `opencode.jsonc`; tambahkan `"package": "./"` ke `plugins` di config proyek/global kamu sendiri (pakai `"./"`, bukan `"."`—OpenCode membaca `"."` sebagai spec paket npm).
- Jalankan `bun run typecheck && bun run build && bun test` setelah setiap perubahan kode. Saat `bun publish`, `prepublishOnly` otomatis menjalankan typecheck, build, dan test, lalu mempublish `dist/` (`package.json` `files: ["dist"]`, `main`/`exports` → `dist/index.js`).
