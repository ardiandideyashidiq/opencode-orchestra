# opencode-orchestra

Plugin OpenCode (`/boost`, `/teamwork`, `/swarm` slash commands + `boost`, `teamwork`, `swarm` tools) yang mereplikasi arsitektur multi-agen Antigravity (**Boost**, **Teamwork**, dan **Swarm**) secara **model-agnostic**—bekerja dengan model apa pun yang aktif di OpenCode (Claude, GPT, Gemini, DeepSeek, Qwen, Ollama, dll.).

## Perintah & Arsitektur

1. **`/boost`** (`DeepCoder` / `DeepInvestigator`):
   - **Layer 0 Worker** → **Adversarial Improvement Worker(s)** → **Independent Orchestrator Spot-Check** (+ targeted fix loop jika gate gagal).
2. **`/teamwork`** (Role-based multi-agent tracks):
   - `--swe` (**SWE Light**): `Implementer` → parallel `Gate Reviewer` + `Critic` → `QA` fix loop → final Gate.
   - `--review` (**Review Track**): parallel `Reviewer` + `Critic` → `Track Synthesizer` (read-only).
   - `--colosseum` (**Colosseum**): competing `Contenders` secara paralel → `Teamwork Judge`.
3. **`/swarm`** (Parallel fan-out & multi-stage pipeline):
   - `--fanout` (**Swarm Orchestrator**): slice planner → parallel `Swarm Workers` (`Promise.allSettled`) → `Swarm Blackboard` → `Synthesizer`.
   - `--pipeline` (**Pipeline Conductor**): Stage 1 parallel workers → Stage 2 `Verification & Critique` → Stage 3 `Synthesizer` + `Swarm Blackboard`.

## Instalasi di OpenCode

Tambahkan direktori plugin ini ke `opencode.jsonc` proyek atau global (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/path/to/opencode-orchestra"
  ]
}
```

Atau dengan opsi konfigurasi:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-orchestra",
      "options": {
        "defaultMode": "auto",
        "improvementRounds": 1,
        "maxExtraVerificationRounds": 1
      }
    }
  ]
}
```

## Penggunaan

Di OpenCode TUI / App:
```text
/boost Perbaiki race condition di connection pool dan tambahkan stress test
/boost --investigate Telusuri kenapa request timeout melonjak di atas 2MB
/boost --coder --rounds=2 Refactor middleware auth ke async

/teamwork --swe --no-interview Implementasi rate limiter dengan unit test
/teamwork --review Audit keamanan parser JWT
/teamwork --colosseum --workers=3 Bandingkan Redis vs SQLite untuk session store

/swarm --fanout --workers=3 --worktree Analisis bottleneck latency di seluruh service
/swarm --pipeline --workers=3 Audit dan desain ulang alur autentikasi
```
