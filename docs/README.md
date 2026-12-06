# Dokumentasi `opencode-orchestra`

Dokumentasi resmi dan transparan untuk **`opencode-orchestra`** — plugin OpenCode V2 (`@opencode/plugin`) yang menyediakan orkestrasi multi-agen (`/boost`, `/teamwork`, `/swarm`) secara model-agnostic.

---

## Ringkasan 5W+1H

| Aspek | Penjelasan |
| :--- | :--- |
| **What (Apa)** | Plugin OpenCode V2 yang menambahkan tiga orkestrasi multi-agen: **`/boost`** (penalaran & perbaikan iteratif), **`/teamwork`** (tim multi-peran dengan QA/audit gate), dan **`/swarm`** (eksekusi worker paralel dengan shared message board). |
| **Why (Mengapa)** | Membawa pola kerja multi-agen dari Antigravity (AGY) ke ekosistem OpenCode V2 secara **model-agnostic**, agar pengguna dapat menjalankan riset mendalam, implementasi terverifikasi, dan kerja paralel lintas model/provider. |
| **Who (Siapa)** | Pengguna OpenCode V2 (developer, researcher, reviewer) dan kontributor plugin yang ingin memahami implementasi saat ini (V1), celah parity terhadap AGY, serta roadmap redesign V2. |
| **Where (Di mana)** | Dijalankan sebagai plugin di lingkungan OpenCode V2 (`"package": "opencode-orchestra@latest"` atau `"./"` untuk pengembangan lokal). Kode sumber berada di `src/`, hasil kompilasi di `dist/`, dan tes di `tests/`. |
| **When (Kapan)** | Digunakan ketika tugas terlalu kompleks untuk satu giliran (*single-turn*): refactoring/bugfix berisiko (`/boost`), proyek multi-peran dengan review/audit (`/teamwork`), atau pemecahan tugas luas secara paralel (`/swarm`). |
| **How (Bagaimana)** | Diinstal via `opencode.jsonc`, dipanggil lewat slash command (`/boost`, `/teamwork`, `/swarm`) atau tool langsung. Untuk pengembangan lokal: `bun install && bun run typecheck && bun run build && bun test`. |

---

## Daftar Isi Dokumentasi

1. **[Arsitektur & Cara Kerja (V1)](architecture.md)**  
   Bedah lengkap cara kerja `/boost`, `/teamwork`, dan `/swarm` pada implementasi saat ini, struktur modul `src/`, alur dispatch & verifikasi, serta batasan aktual V1.
2. **[Konfigurasi & Penggunaan](configuration.md)**  
   Panduan instalasi npm & lokal, opsi konfigurasi `opencode.jsonc`, seluruh flag slash command, serta skema tool yang akurat sesuai `src/index.ts`.
3. **[Reverse Engineering & Audit Parity AGY](reverse-engineering.md)**  
   Metodologi RE terhadap Antigravity (AGY) serta audit jujur 4 putaran mengenai seluruh celah parity, bug kritis, dan penyebab kebingungan model di tengah session.
4. **[Referensi API OpenCode V2 (`@opencode/plugin`)](opencode-v2-api.md)**  
   Peta *ground-truth* seluruh API yang tersedia di `@opencode/plugin@^2.4.3` — memisahkan API yang sudah dipakai, API canggih yang belum dimanfaatkan, dan limitasi asli SDK.
5. **[Blueprint Redesign Arsitektur V2](v2-redesign.md)**  
   Rencana perbaikan bertahap (P0 → P1 → P2) untuk mengubah `opencode-orchestra` dari batch-pipeline statis menjadi runtime multi-agen reaktif setara AGY.

---

## Pengembangan Lokal Singkat

Detail entrypoint, invariant OpenCode V2, dan konvensi repo tersedia di [`AGENTS.md`](../AGENTS.md).

```bash
bun install
bun run typecheck && bun run build && bun test
```

> **Catatan config lokal:** Repo ini tidak menyimpan `opencode.jsonc`. Tambahkan `"package": "./"` (bukan `"."`) pada array `plugins` di config proyek/global milikmu.
