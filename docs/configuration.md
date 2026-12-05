# Konfigurasi & Penggunaan

## 1. Instalasi di `opencode.jsonc`

Pasang rilis terbaru `opencode-orchestra@latest` dari npm tanpa clone manual:

```sh
opencode plugin add opencode-orchestra@latest
```

Atau tambahkan langsung ke `opencode.jsonc` proyek atau global (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-orchestra@latest"]
}
```

Dengan opsi konfigurasi lengkap:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-orchestra@latest",
      "options": {
        "defaultMode": "auto",
        "improvementRounds": 1,
        "maxExtraVerificationRounds": 1,
        "teamworkDefaultMode": "auto",
        "teamworkQaRounds": 1,
        "teamworkWorkers": 2,
        "swarmDefaultMode": "auto",
        "swarmWorkers": 3,
        "model": "anthropic/claude-sonnet-4"
      }
    }
  ]
}
```

Gunakan `opencode plugin update` untuk memperbarui `opencode-orchestra@latest` ke rilis terbaru (atau pin ke versi spesifik seperti `opencode-orchestra@1.1.0` bila perlu). Catatan pengembangan (bukan instalasi pengguna): clone repo, jalankan `bun install && bun run build`, lalu tambahkan `"package": "./"` ke `plugins` di config proyek/global kamu sendiri (pakai `"./"`, bukan `"."`—OpenCode membaca `"."` sebagai spec paket npm). Cek status dengan `opencode plugin list` / `opencode plugin check`.

### Tabel Opsi Plugin

| Opsi | Tipe / Rentang | Default | Keterangan |
| --- | --- | --- | --- |
| `defaultMode` | `"auto" \| "coder" \| "investigate"` | `"auto"` | Mode default `/boost`. |
| `improvementRounds` | `number` (`0..5`) | `1` | Jumlah ronde *Improvement Worker* setelah `Worker L0` pada `/boost`. |
| `maxExtraVerificationRounds` | `number` (`0..3`) | `1` | Maksimum ronde perbaikan tambahan jika *spot-check* `/boost` gagal. |
| `teamworkDefaultMode` | `"auto" \| "swe" \| "review" \| "colosseum" \| "audit" \| "discover"` | `"auto"` | Mode default `/teamwork`. |
| `teamworkQaRounds` | `number` (`0..3`) | `1` | Jumlah ronde QA/audit pada `/teamwork`. |
| `teamworkWorkers` | `number` (`2..5`) | `2` | Jumlah *worker* paralel untuk `/teamwork`. |
| `swarmDefaultMode` | `"auto" \| "fanout" \| "pipeline"` | `"auto"` | Mode default `/swarm`. |
| `swarmWorkers` | `number` (`2..6`) | `3` | Jumlah *worker* / *slice* untuk `/swarm`. |
| `model` | `string` (`provider/model`) | *(inherit)* | Override model untuk semua *worker*; kosongkan agar mewarisi model aktif sesi. |

---

## 2. Penggunaan Slash Commands

### `/boost`
```text
/boost Perbaiki race condition di session cache dan tambahkan test
/boost --investigate Telusuri penyebab timeout saat payload > 2MB
/boost --coder --rounds=2 --model=openai/gpt-5 Refactor middleware auth ke async
```

### `/teamwork`
```text
/teamwork Bangun modul rate-limiter lengkap dengan test dan benchmark
/teamwork --swe --qa-rounds=2 --workers=3 --no-interview Migrasi layer database ke connection pool baru
/teamwork [skip-interview] --review Audit keamanan seluruh endpoint autentikasi
/teamwork --audit Audit keamanan, error handling, dan edge case di payment service
/teamwork --discover Telusuri akar masalah memory leak pada background worker
/teamwork --colosseum --workers=3 Bandingkan 3 desain algoritma caching terbaik
```

### `/swarm`
```text
/swarm Tambahkan unit test untuk semua modul di src/
/swarm --fanout --workers=4 --worktree Audit performa, keamanan, error handling, dan typing
/swarm --pipeline --workers=3 Rancang skema, implementasi API, lalu tulis test integrasi
```

---

## 3. Penggunaan sebagai Tools

Agen OpenCode juga dapat memanggil langsung tool berikut:
- `boost({ task, mode?, rounds?, model? })`
- `teamwork({ task, mode?, qaRounds?, workers?, scopingContext?, model? })`
- `swarm({ task, mode?, workers?, useWorktree?, model? })`
- `swarm_board_post({ boardId, author, to?, channel?, message })`
- `swarm_board_read({ boardId, afterSeq?, channel?, workerId? })`
- `swarm_board_head({ boardId })`
- `swarm_wait_check({ boardId, workerId, afterSeq? })`

---

## 4. Alur Dispatch dan Verifikasi

1. Slash command menampilkan pesan pengguna apa adanya. Direktif orchestrator masuk ke context model, bukan ke percakapan.
2. Tool mengembalikan konfirmasi dispatch segera. Satu head orchestrator mengendalikan seluruh worker dan verifier.
3. Setelah pipeline selesai, verifier subagent independen memeriksa klaim terhadap workspace. Untuk kerja coding ia menjalankan build atau test yang relevan.
4. Hanya jawaban `STATUS: PASS` yang dinggap verified. Jika verifier terblokir atau tidak konklusif setelah percobaan terbatas, completion menyebut blocker konkret, bukan melaporkan laporan worker sebagai hasil.
5. Sesi utama memeriksa klaim yang material dan menjawab hanya pertanyaan pengguna, tanpa narasi proses atau siapa yang benar.
