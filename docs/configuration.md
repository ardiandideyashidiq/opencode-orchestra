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
/boost [--coder | --investigate | --auto] [--solo | --delegate] [--rounds N] [--worktree] [--no-verify] [--model provider/model] [--] <task>
```
- Gunakan `--coder` (`-c`) untuk perubahan kode & pengujian; `--investigate` (`-i`) untuk analisis/riset read-only.
- Gunakan `--solo` (`--fast`) untuk mengeksekusi tugas sederhana secara langsung, atau `--delegate` (`--deep`) untuk memaksa *pipeline* penuh (default `auto`).
- Gunakan `--rounds N` (`-r N`, `0..5`) untuk mengatur jumlah putaran perbaikan (default `1` pada `delegate`, `0` pada `solo`).
- Gunakan `--worktree` (`-w`) untuk mengisolasi worker `coder` di git worktree terpisah dengan rollback otomatis saat gagal/abort, dan `--no-verify` (`--skip-verify`) untuk melewati verifikasi Phase 3.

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
- `--worktree`: membuat git worktree per worker (perubahan dapat di-merge/reconcile oleh coordinator atau dibersihkan saat rollback/kill).

---

## 6. How — Bagaimana Skema Tool Aktual Bekerja?

Semua tool berikut terdaftar di `src/index.ts` (dengan `additionalProperties: false`):

### Tool Orkestrasi Utama
- **`boost`**: `{ task, mode?, routing?, rounds?, useWorktree?, skipVerification?, model?, additionalContext?, continueSessionID? }`
- **`teamwork`**: `{ task, mode?, maxQaRounds?, workers?, scopingContext?, model?, additionalContext? }`
- **`swarm`**: `{ task, mode?, workers?, worktree?, model?, additionalContext? }`

### Tool Shared Board & Kontrol (Swarm)
- **`swarm_board_post`**: `{ boardId, author?, message, channel?, to?, replyTo?, tags? }`
- **`swarm_board_read`**: `{ boardId, channel?, sinceSeq?, limit? }`
- **`swarm_board_head`**: `{ boardId }`
- **`swarm_board_status`**: `{ boardId }` — mengembalikan status member, read cursor, latest post seq, channel, task, dan deteksi stall (`detectBoardStalls`).
- **`swarm_wait_check`**: `{ boardId, workerId?, lastSeenSeq? }`
- **`swarm_task`**: `{ boardId, op, id?, title?, assignee?, status?, summary? }` — membuat, memperbarui, atau melihat daftar task terstruktur di board.

## 4. Alur Dispatch dan Verifikasi

1. Slash command menampilkan pesan pengguna apa adanya. Direktif orchestrator masuk ke context model, bukan ke percakapan.
2. Satu pipeline mengendalikan seluruh worker dan verifier. Sesi utama tidak menyelesaikan tugas sendiri dan menunggu hasil tanpa mengirim laporan progres.
3. Setelah pipeline selesai, verifier subagent independen memeriksa klaim terhadap workspace. Untuk kerja coding ia menjalankan build atau test yang relevan.
4. Hanya jawaban `STATUS: PASS` yang diteruskan sebagai hasil. Jika verifikasi terblokir atau tidak konklusif, sesi utama menyampaikan kendala yang perlu ditangani.
5. Laporan worker dan percakapan internal tidak diceritakan ulang kepada pengguna.
