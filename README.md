# opencode-orchestra

Plugin OpenCode V2 (`@opencode/plugin`) yang menyediakan tiga *pipeline* orkestrasi multi-agen (`/boost`, `/teamwork`, `/swarm`) secara **model-agnostic**—mewarisi model aktif sesi OpenCode (atau *override* via `--model` / konfigurasi).

## Perintah

| Perintah | Tool | Ringkasan Alur |
| --- | --- | --- |
| `/boost` | `boost` | Routing adaptif `solo` vs `delegate` (`DeepCoder` / `DeepInvestigator` → *Improvement Worker* → *Orchestrator Spot-Check*) dengan isolasi `--worktree` opsional & persistensi state run. |
| `/teamwork` | `teamwork` | Orkestrasi berbasis peran (`--swe`, `--review`, `--colosseum`, `--audit`, `--discover`) dengan *scoping interview* opsional (`--no-interview` / `[skip-interview]`), gerbang verifikasi paralel, dan persistensi milestone. |
| `/swarm` | `swarm` | Eksekusi *worker* paralel (`--fanout` / `--pipeline`) dengan *shared message board* multi-channel (`@mention` & *idle park-guard*) dan isolasi *git worktree* opsional (`--worktree`). |

## Instalasi

```sh
opencode plugin add opencode-orchestra@latest
```

Atau tambahkan ke `opencode.jsonc` proyek / `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-orchestra@latest"]
}
```

Perbarui ke rilis terbaru dengan `opencode plugin update` (atau pin ke versi spesifik seperti `opencode-orchestra@1.1.0` bila perlu). Cek status dengan `opencode plugin list` / `opencode plugin check`.

Untuk pengembangan lokal: `bun install && bun run build`, lalu tambahkan `"package": "./"` ke `plugins` pada config lokal (gunakan `"./"`, bukan `"."`).

## Penggunaan

Perintah `/boost`, `/teamwork`, dan `/swarm` mendelegasikan pekerjaan dan menunggu hasil terverifikasi sebelum menjawab. Sidebar TUI menampilkan aktivitas worker Orchestra (Boost, Teamwork, dan Swarm) untuk sesi yang sedang dibuka. Gunakan `/boost-clear-history` untuk menyembunyikan riwayat selesai tanpa menghapus sesi atau menghentikan pekerjaan yang sedang berjalan.

```text
/boost Perbaiki race condition di connection pool dan tambahkan stress test
/boost --investigate Telusuri kenapa request timeout melonjak di atas 2MB
/teamwork --swe --no-interview Implementasi rate limiter dengan unit test
/teamwork --colosseum --workers=3 Bandingkan Redis vs SQLite untuk session store
/swarm --fanout --workers=3 --worktree Analisis bottleneck latency di seluruh service
/swarm --pipeline --workers=3 Audit dan desain ulang alur autentikasi
```

## Dokumentasi

- [Daftar Isi Dokumentasi](docs/README.md)
- [Arsitektur & Cara Kerja](docs/architecture.md)
- [Konfigurasi, Opsi, Flag & Skema Tool](docs/configuration.md)
- [Catatan Reverse Engineering](docs/reverse-engineering.md)
