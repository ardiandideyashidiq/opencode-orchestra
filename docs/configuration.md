# Konfigurasi & Penggunaan (`opencode-orchestra`)

Panduan instalasi, konfigurasi `opencode.jsonc`, flag slash command, dan skema tool aktual sesuai implementasi `src/index.ts` — disusun dengan kerangka **5W+1H**.

---

## 1. What — Apa yang Bisa Dikonfigurasi?

Plugin menerima opsi konfigurasi melalui `options` pada entri `plugins` di `opencode.jsonc`:

| Opsi | Tipe | Default | Fungsi |
| :--- | :--- | :--- | :--- |
| `defaultMode` | `"auto" \| "coder" \| "investigate"` | `"auto"` | Mode default untuk `/boost`. |
| `defaultRounds` | `number` | `1` | Jumlah ronde `ImprovementWorker` untuk `/boost`. |
| `teamworkDefaultMode` | `"auto" \| "swe" \| "review" \| "audit" \| "discover" \| "colosseum"` | `"auto"` | Track default untuk `/teamwork`. |
| `teamworkMaxQaRounds` | `number` | `2` | Batas maksimal ronde QA fix loop pada track `swe`. |
| `swarmDefaultMode` | `"auto" \| "fanout" \| "pipeline"` | `"auto"` | Mode default untuk `/swarm`. |
| `swarmDefaultWorkers` | `number` (`2..6`) | `3` | Jumlah worker paralel default untuk `/swarm`. |
| `model` | `string` (`"provider/model"`) | *(warisi parent)* | Override model default untuk semua worker jika diinginkan. |

---

## 2. Why — Mengapa Config Tidak Disimpan di Repo Ini?

Repo `opencode-orchestra` sengaja tidak meng-commit `opencode.jsonc` agar tidak menimpa konfigurasi global/proyek milik pengguna. Pengguna menambahkan entri plugin sendiri di file konfigurasi OpenCode masing-masing.

---

## 3. Who — Siapa yang Menggunakan Mode Instalasi Mana?

- **Pengguna umum:** Instal dari npm registry menggunakan `"package": "opencode-orchestra@latest"`.
- **Kontributor / pengembang lokal:** Clone repo, jalankan `bun install && bun run build`, lalu arahkan ke `"package": "./"` (gunakan `"./"`, **bukan** `"."`, karena OpenCode membaca `"."` sebagai spesifikasi paket npm).

---

## 4. Where — Di Mana Konfigurasi Diletakkan?

Tambahkan ke `opencode.jsonc` di root proyek atau konfigurasi global OpenCode:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-orchestra@latest",
      "options": {
        "defaultMode": "auto",
        "defaultRounds": 1,
        "teamworkDefaultMode": "auto",
        "teamworkMaxQaRounds": 2,
        "swarmDefaultMode": "auto",
        "swarmDefaultWorkers": 3
        // "model": "anthropic/claude-sonnet-4-5"
      }
    }
  ]
}
```

---

## 5. When — Kapan Memakai Flag Slash Command?

### `/boost`
```text
/boost [--coder | --investigate | --auto] [--rounds N] [--model provider/model] [--] <task>
```
- Gunakan `--coder` untuk perubahan kode & pengujian; `--investigate` untuk analisis/riset read-only.
- Gunakan `--rounds N` untuk menambah jumlah putaran perbaikan (default `1`).

### `/teamwork`
```text
/teamwork [--swe | --review | --audit | --discover | --colosseum] [--qa-rounds N] [--workers N] [--no-interview] [--model provider/model] [--] <task>
```
- Gunakan `--no-interview` (atau `[skip-interview]`) untuk langsung mengeksekusi tanpa fase scoping interview.
- `--workers N` saat ini hanya dipakai oleh track `colosseum` (track lain mengabaikannya).

### `/swarm`
```text
/swarm [--fanout | --pipeline] [--workers N] [--worktree] [--model provider/model] [--] <task>
```
- `--workers N`: dibatasi antara `2` sampai `6`.
- `--worktree`: membuat git worktree per worker.
  > **Peringatan V1:** Di implementasi V1 saat ini, blok `finally` di `src/swarm.ts` menghapus worktree dengan `force: true` sebelum return sehingga editan kode di `--worktree` ikut terhapus. Jangan gunakan `--worktree` untuk tugas penulisan kode sebelum perbaikan P0 di [Blueprint Redesign V2](v2-redesign.md) selesai.

---

## 6. How — Bagaimana Skema Tool Aktual Bekerja?

Semua tool berikut terdaftar di `src/index.ts` (dengan `additionalProperties: false`):

### Tool Orkestrasi Utama
- **`boost`**: `{ task, mode?, rounds?, model?, additionalContext?, continueSessionID? }`
- **`teamwork`**: `{ task, mode?, maxQaRounds?, workers?, scopingContext?, model?, additionalContext? }`
- **`swarm`**: `{ task, mode?, workers?, worktree?, model?, additionalContext? }`

> **Catatan `additionalContext` (V1):** Jika diisi, pipeline V1 saat ini melewati `extractConversationContext()` dari parent session. Gunakan hanya jika kamu menyertakan konteks yang sudah lengkap, atau tunggu perbaikan penggabungan konteks di V2.

### Tool Shared Board (Swarm)
- **`swarm_board_post`**: `{ boardId, author, message, to?, tags? }`
- **`swarm_board_read`**: `{ boardId, sinceSeq?, limit? }`
- **`swarm_board_head`**: `{ boardId }`
- **`swarm_wait_check`**: `{ boardId, workerId, lastSeenSeq? }`

> **Catatan Transparansi V1:** Meskipun `src/board.ts` sudah mendukung `channel`, skema tool `swarm_board_post` dan `swarm_board_read` di `src/index.ts` saat ini **belum** menyertakan `channel` maupun `workerId` (dengan `additionalProperties: false`). Sinkronisasi skema ini masuk prioritas P0 di [Blueprint Redesign V2](v2-redesign.md).

## 4. Alur Dispatch dan Verifikasi

1. Slash command menampilkan pesan pengguna apa adanya. Direktif orchestrator masuk ke context model, bukan ke percakapan.
2. Satu pipeline mengendalikan seluruh worker dan verifier. Sesi utama tidak menyelesaikan tugas sendiri dan menunggu hasil tanpa mengirim laporan progres.
3. Setelah pipeline selesai, verifier subagent independen memeriksa klaim terhadap workspace. Untuk kerja coding ia menjalankan build atau test yang relevan.
4. Hanya jawaban `STATUS: PASS` yang diteruskan sebagai hasil. Jika verifikasi terblokir atau tidak konklusif, sesi utama menyampaikan kendala yang perlu ditangani.
5. Laporan worker dan percakapan internal tidak diceritakan ulang kepada pengguna.
