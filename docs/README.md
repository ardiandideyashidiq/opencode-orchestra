# Dokumentasi `opencode-orchestra`

`opencode-orchestra` adalah plugin OpenCode yang menyediakan tiga *pipeline* orkestrasi multi-agen secara **model-agnostic** (bekerja dengan model apa pun yang aktif di OpenCode):

- **`/boost`** (`boost` tool) — Penalaran mendalam iteratif (`DeepCoder` / `DeepInvestigator` → `ImprovementWorker` → *Orchestrator Spot-Check*).
- **`/teamwork`** (`teamwork` tool) — Orkestrasi proyek multi-peran (`swe`, `review`, `colosseum`) dengan gerbang *QA/audit* dan verifikasi independen.
- **`/swarm`** (`swarm` tool) — Eksekusi *worker* paralel (`fanout` / `pipeline`) untuk memecah tugas luas menjadi beberapa *slice* independen lalu mensintesis dan memverifikasinya.

## Daftar Isi

- [Arsitektur & Cara Kerja](architecture.md) — Penjelasan alur `/boost`, `/teamwork`, dan `/swarm`, desain model-agnostic, serta struktur kode sumber.
- [Konfigurasi & Penggunaan](configuration.md) — Instalasi di `opencode.jsonc`, seluruh opsi konfigurasi, flag slash command, serta skema tool.
- [Catatan Reverse Engineering](reverse-engineering.md) — Metodologi RE pada binary `agy`, ekstraksi prompt `owl`/`DeepCoder`/`DeepInvestigator`, dan adaptasinya ke OpenCode V2.
