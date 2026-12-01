# Catatan Reverse Engineering (`agy` → `opencode-orchestra`)

Dokumen ini menjelaskan langkah-langkah *reverse engineering* yang dilakukan terhadap binary Antigravity CLI (`/home/rd/.local/bin/agy`) dan bagaimana hasilnya diadaptasi menjadi plugin OpenCode V2 yang *model-agnostic*.

## 1. Identifikasi Target & Metadata Binary

Target yang dianalisis adalah `/home/rd/.local/bin/agy` (ELF 64-bit LSB pie executable, x86-64, *stripped*, ~268.6 MiB, SHA-256 `f4fd2a6b777d25a19f08a48c6959908fd1fbb3bd63d918d4937ae8f925e59b48`).

1. **Inspeksi awal dengan REA (`reverse-engineer-anything`)**:
   - `open_binary(path="/home/rd/.local/bin/agy")` mengonfirmasi format `elf` (`x86_64`).
   - `inspect_artifact(detail="summary")` menunjukkan binary bukan carrier Bun/Deno/Node SEA.
   - `inspect_go_binary(path="/home/rd/.local/bin/agy", max_input_bytes=300000000, detail="summary")` mengidentifikasi binary sebagai **Go** (`go1.28-20261102-RC01`, arsitektur `amd64`, 64-bit).

## 2. Pencarian Simbol & Prompt di `.rodata`

Karena binary Go menyimpan literal string secara kontigu di segmen `.rodata`, pencarian string langsung pada binary menemukan paket internal untuk `/boost`, `/teamwork`, dan `/swarm`:

- **Paket `/boost` (codename internal `owl`)**:
  - `google3/third_party/jetski/cortex/customizations/builtin/owl/owl.OrchestratorPrompt`
  - `google3/third_party/jetski/cortex/customizations/builtin/owl/owl.DeepCoderAgent`
  - `google3/third_party/jetski/cortex/customizations/builtin/owl/owl.DeepInvestigatorAgent`
  - `.../owl/deepcoder/deepcoder.{CoordinatorPrompt,WorkerL0Prompt,ImprovementWorkerPrompt}`
  - `.../owl/deepinvestigator/deepinvestigator.{CoordinatorPrompt,WorkerL0Prompt,ImprovementWorkerPrompt}`
- **Paket `/teamwork` & `/swarm`**:
  - Ditemukan referensi peran `teamwork_document_victory_auditor`, `sentinel`, serta mekanisme `swarm_read_board`, `swarm_board_head`, `swarm_wait_check`, dan `swarm_park_guard`.

Contoh skrip Python untuk mengekstrak blok string di sekitar *anchor* tertentu dari `.rodata`:

```python
import re

data = open("/home/rd/.local/bin/agy", "rb").read()
anchors = [
    b"A previous worker has already attempted",
    b"A previous worker has already investigated",
    b"Untested Edge Cases",
    b"Remaining Questions & Gaps",
]

for pat in anchors:
    pos = data.find(pat)
    if pos != -1:
        chunk = data[pos:pos + 3500].decode("utf-8", "replace")
        m = re.search(r"[\x00-\x08\x0b-\x1f\ufffd]", chunk)
        if m:
            chunk = chunk[:m.start()]
        print(f"=== {pat.decode()} ===\n{chunk}\n")
```

## 3. Temuan Utama Perilaku Asli

### `/boost` (`owl`)
1. **Routing 2 jalur**: Orchestrator memilih `DeepCoder` (implementasi/perbaikan/refactor) atau `DeepInvestigator` (analisis *root cause* *read-only*).
2. **Layer 0 Worker**: Mengerjakan solusi/investigasi awal dan wajib mengakhiri laporan dengan format jujur (*Skepticism Disclaimer*, *Verification Record* dengan pemisahan *Deep* vs *Shallow Verification*, *Known Issues*, dan *Untested Edge Cases & Next Step* atau *Remaining Questions & Gaps*).
3. **Adversarial Improvement Worker**:
   - Wajib memahami `<original_task>` **secara independen terlebih dahulu** sebelum membaca `<prior_attempt>` untuk mencegah *anchoring bias*.
   - Memperlakukan `<prior_attempt>` sebagai hipotesis yang belum terverifikasi (*"You are not a rubber stamp"*).
   - Untuk *coding*: mencatat masalah dengan pola `input -> expected -> actual -> root cause`, memperbaiki, dan menguji ulang.
   - Untuk *investigation*: mencatat masalah dengan pola `claim -> evidence cited -> what the code actually shows -> corrected finding`.
4. **Orchestrator Spot-Check**: Memeriksa ulang hasil akhir terhadap seluruh requirement dan mengulang ronde jika masih ada celah.

### `/teamwork` & `/swarm`
- **`/teamwork`**: Orkestrasi berbasis peran (*Implementer*, *Reviewer/Critic*, *QA/Victory Auditor*, dan *Colosseum + Judge*).
- **`/swarm`**: Pemecahan tugas paralel menjadi beberapa *slice* independen (*fan-out*) atau berantai (*pipeline*) disertai sintesis hasil akhir.

## 4. Adaptasi ke OpenCode V2 (`@opencode/plugin`)

Agar bekerja dengan **model apa pun** di OpenCode tanpa bergantung pada runtime atau tool internal `agy` (`send_message`, `invoke_subagent`, `swarm_read_board`, dll.):

| Komponen di `agy` | Adaptasi di `opencode-orchestra` |
| --- | --- |
| `invoke_subagent` + `send_message` | `ctx.session.create({ parentID, title, model })` + `prompt` + `wait` + `context` di [`src/pipeline.ts`](../src/pipeline.ts) |
| Model spesifik vendor | Membaca `parent.model` via `ctx.session.get({ sessionID })` sehingga otomatis mengikuti model aktif sesi induk (atau `--model` jika di-override) |
| Slash command UI (`agy`) | `ctx.command.transform` memanggil `ctx.session.prompt` agar judul sesi & progres UI utama tampil, lalu mengarahkan agen memanggil tool `boost` / `teamwork` / `swarm` dengan `context.progress` |
| Prompt `DeepCoder` / `DeepInvestigator` | Diekstrak intinya ke [`src/prompts.ts`](../src/prompts.ts) dengan instruksi *tool-agnostic* |
