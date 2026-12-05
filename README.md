# opencode-orchestra

Plugin OpenCode (`/boost`, `/teamwork`, `/swarm` slash commands + `boost`, `teamwork`, `swarm` tools) yang mereplikasi arsitektur multi-agen Antigravity (**Boost**, **Teamwork**, dan **Swarm**) secara **model-agnostic**—bekerja dengan model apa pun yang aktif di OpenCode (Claude, GPT, Gemini, DeepSeek, Qwen, Ollama, dll.).

## Perintah & Arsitektur

1. **`/boost`** (`DeepCoder` / `DeepInvestigator`):
   - **Layer 0 Worker** → **Adversarial Improvement Worker(s)** (dengan *adaptive early-stop* saat laporan sudah bersih) → **Independent Orchestrator Spot-Check** (+ targeted fix loop jika gate gagal).
2. **`/teamwork`** (Role-based multi-agent tracks, mendukung `--no-interview` / `[skip-interview]`):
   - `--swe` (**SWE Light**): `Implementer` → parallel `Gate Reviewer` + `Critic` → `QA` fix loop dengan *cumulative open-issues ledger* → final Gate.
   - `--review` (**Review Track**): parallel `Reviewer` + `Critic` → `Track Synthesizer` (read-only).
   - `--colosseum` (**Colosseum**): competing `Contenders` secara paralel → independent `Proof Verifier` → `Teamwork Judge`.
   - `--audit` (**Audit Track**): parallel security/correctness/edge-case auditors → `Audit Synthesizer` (read-only).
   - `--discover` (**Discover Track**): parallel discovery investigators → `Discovery Synthesizer` (read-only).
3. **`/swarm`** (Parallel fan-out & multi-stage pipeline):
   - `--fanout` (**Swarm Orchestrator**): slice planner → parallel `Swarm Workers` (`Promise.allSettled`) + multi-channel board (`@mention` routing & idle park-guard) → `Swarm Blackboard` → `Synthesizer`.
   - `--pipeline` (**Pipeline Conductor**): Stage 1 parallel workers → Stage 2 `Verification & Critique` → Stage 3 `Synthesizer` + `Swarm Blackboard`.

## Instalasi di OpenCode

Pasang langsung dari GitHub tanpa clone manual (OpenCode yang mengambil repositorinya; `dist/` sudah termasuk di repo, script `prepare` hanya sebagai cadangan):

```sh
opencode plugin add github:ardiandideyashidiq/opencode-orchestra#main
```

Atau tambahkan ke `opencode.jsonc` proyek / `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:ardiandideyashidiq/opencode-orchestra#main"]
}
```

Dengan opsi konfigurasi:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:ardiandideyashidiq/opencode-orchestra#main",
      "options": {
        "defaultMode": "auto",
        "improvementRounds": 1,
        "maxExtraVerificationRounds": 1
      }
    }
  ]
}
```

Gunakan `#main` agar `opencode plugin update` bisa menarik commit terbaru. Untuk versi tetap, ganti dengan tag rilis atau hash commit lengkap. Cek status dengan `opencode plugin list` / `opencode plugin check`.

Untuk pengembangan lokal, clone repo lalu jalankan `bun install && bun run build`, dan arahkan config ke `"package": "./"` seperti di `opencode.jsonc` repo ini.

## Penggunaan

Di OpenCode TUI / App:
```text
/boost Perbaiki race condition di connection pool dan tambahkan stress test
/boost --investigate Telusuri kenapa request timeout melonjak di atas 2MB
/boost --coder --rounds=2 Refactor middleware auth ke async

/teamwork --swe --no-interview Implementasi rate limiter dengan unit test
/teamwork [skip-interview] --review Audit keamanan parser JWT
/teamwork --audit Audit celah keamanan dan error handling di modul auth
/teamwork --discover Eksplorasi akar masalah memory leak di worker pool
/teamwork --colosseum --workers=3 Bandingkan Redis vs SQLite untuk session store

/swarm --fanout --workers=3 --worktree Analisis bottleneck latency di seluruh service
/swarm --pipeline --workers=3 Audit dan desain ulang alur autentikasi
```
