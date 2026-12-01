# CallSift

Batch-classify customer-support call recordings into a strict 9-field QA JSON schema by fusing an audio LLM and a transcript vote with deterministic rules, under $0.003 per audio-minute.

![CallSift dashboard screenshot](docs/screenshot.png)
<!-- TODO: add docs/screenshot.png -->

The output for every clip is exactly these nine fields: `emotional_tone`, `emotional_intensity`, `background_noise_present`, `background_noise_type`, `background_noise_severity`, `audio_quality`, `speaker_overlap_present`, `long_silence_present`, `confidence`.

## Quickstart

Requirements: Node 22 LTS, npm 10+ (ruff for the Python lint), a Cloudflare account (Workers Paid for Workers AI beyond the free daily cap), and a Gemini API key from a project with billing linked.

```bash
npm install
cp apps/api/.dev.vars.example apps/api/.dev.vars     # fill in the four values
npm run check                                        # lint + typecheck + unit tests

# local D1 schema, then the Worker (http://localhost:8787) and the dashboard
npm run db:apply:local --workspace @callsift/api
npm run dev:api
npm run dev:web
```

Workers AI and the Gemini API are remote even in local dev, so analysing audio needs `npx wrangler login` and a real `GEMINI_API_KEY`.

**Deploy:**

```bash
npx wrangler login
npx wrangler d1 create callsift-db                   # paste the id into apps/api/wrangler.jsonc
npx wrangler r2 bucket create callsift-audio
npm run db:apply                                     # drizzle migrations -> remote D1
npx wrangler secret put GEMINI_API_KEY               # paid tier: free tier may train on content
npx wrangler secret put AUTH_USERNAME
npx wrangler secret put AUTH_PASSWORD
npx wrangler secret put SESSION_SECRET               # any long random string
npm run deploy                                       # check + build web + deploy worker
npx wrangler r2 bucket lifecycle add callsift-audio --name expire-audio \
  --prefix "batches/" --expire-days 30
```

**Using the dashboard:** sign in, start a new batch, drop a ZIP or folder of audio plus a CSV manifest with columns `name,result_json` (`result_json` may be empty or omitted). Review the validation report (nothing uploads or spends before you continue), then upload and start. Per-file progress streams live; a bad file becomes an error row and never blocks the batch. Download the results CSV (`name,result_json`), results JSON, or a diagnostics CSV with per-stage timings, cost and engine internals. Supported audio: `.ogg/.opus .wav .mp3 .m4a .aac .flac .webm`, ≤ 100 MB per file, ≤ 500 files per batch.

## Evaluation

**Headline: 84/244 = 34% of labelled fields correct on a 182-clip out-of-domain probe set, against 75/244 for the audio engine alone.** Measured before the prompt was generalised to generic support calls; re-run to confirm.

The probe set is built from permissively licensed public corpora (VocalAffectBench, CREMA-D, DEMAND, VoxConverse), band-limited to 300–3400 Hz and Opus-encoded to resemble phone audio. Labels are partial: each clip claims only what its construction or source dataset establishes. It is a stress test of fusion rules on audio they were not designed against, not an accuracy estimate for real calls (its tone clips are acted and delivery-only). Full tables: [`eval/report-probe.md`](eval/report-probe.md); method and caveats: [`docs/design.md`](docs/design.md).

Reproduce:

```bash
python3 -m venv eval/.venv && eval/.venv/bin/pip install numpy remotezip
eval/.venv/bin/python eval/probe/build_probe.py        # downloads + constructs, ~2.5 GB
CALLSIFT_URL=http://localhost:8787 CALLSIFT_USER=... CALLSIFT_PASS=... \
  python3 eval/run_eval.py --probe                     # writes eval/results-probe.jsonl + report-probe.md
python3 eval/run_eval.py --rerender                    # rebuild the report only, no API calls
```

On your own labelled clips (a folder of audio plus a `labels.csv` in `name,result_json` form):

```bash
CALLSIFT_URL=http://localhost:8787 CALLSIFT_USER=... CALLSIFT_PASS=... \
CALLSIFT_CALLS=/path/to/folder python3 eval/run_eval.py --runs 3
# --baseline: single audio call, no fusion — the comparison the ensemble must beat
```

This also runs constructed-ground-truth perturbations (inserted silence, noise overlay, heavy re-encode) and the committed spoken prompt-injection fixture (`eval/fixtures/spoken_injection.ogg`). `eval/batch_smoke.py` exercises the full batch workflow end to end, including a corrupt file and a missing manifest row.

## Architecture

```mermaid
flowchart TB
  subgraph web["apps/web — Next.js static export"]
    UI[Dashboard]
  end

  subgraph api["apps/api — Cloudflare Worker"]
    HTTP["HTTP (Hono controllers, session, rate limits)"]
    WF["Workflow: one durable instance per batch,<br/>per-file steps, retries, failure isolation"]
    subgraph services["Services"]
      BS[batch.service]
      AS["analysis.service<br/>engines → fusion → tiebreak"]
    end
    subgraph adapters["Adapters"]
      GEM["gemini (audio LLM)"]
      WHI["whisper (ASR)"]
      TXT["textvote (Llama)"]
      SC["sidecar (DNSMOS / YAMNet / OSD, off by default)"]
      D1[(D1)]
      R2[(R2)]
    end
  end

  subgraph core["packages/core — pure domain, no platform imports"]
    CON[contract: one Zod schema]
    FUS[fusion rules]
    MAN[manifest validation]
    EXP[CSV / JSON export]
  end

  UI --> HTTP
  HTTP --> BS
  HTTP --> AS
  BS --> WF
  WF --> AS
  AS --> GEM & WHI & TXT & SC
  WHI --> TXT
  AS --> FUS
  BS --> D1 & R2
  WF --> D1
  services -.-> core
  adapters -.-> core
```

- `packages/core` holds the contract, fusion, manifest and export logic as pure TypeScript. The output contract is one Zod schema; the TS type, the runtime validator and Gemini's `responseSchema` are all generated from it.
- `apps/api` is the only platform-aware code: a single composition root (`src/container.ts`) picks adapters, every query lives in `src/adapters/d1.ts` (Drizzle; schema in `src/adapters/db/schema.ts`, migrations in `apps/api/drizzle/`), and controllers stay thin.
- `apps/api/sidecar` is an optional Cloudflare Container (ffmpeg + onnxruntime) measuring perceptual noise, sound events and overlapped speech. Audio stays inside the Cloudflare account.
- `apps/web` is a static export served by the same Worker: one origin, no CORS, and a strict CSP whose inline-script hashes are pinned at build time (`apps/web/scripts/csp.mjs`).

## Design decisions and tradeoffs

**Engine fusion.** The audio LLM hears prosody and non-speech sound but can be swayed by background speech; the transcript vote reads words but cannot hear. They come from different model lineages, so their failures are less correlated. Fusion follows one rule: the text vote may move a label only toward something it found explicit lexical evidence *for*, or veto a claim whose lexical support is measurably absent. Acoustic fields stay with the audio engine; deterministic signals (ASR gaps, Opus packet statistics) override where they are reliable, such as the codec floor that catches starved encodes both engines call "clear". Every rule checks its own premise, and the probe set exists to catch rules that do not generalise. Cost: three engine calls per clip instead of one, and rules that need maintenance. Details in [`docs/design.md`](docs/design.md).

**Cost caps.** Reasoning tokens bill at the output rate, so the primary model is pinned to `gemini-3.1-flash-lite` with `thinkingBudget: 0`, guarded by unit tests as a cost invariant. On top of that: per-batch caps (≤ 500 files, ≤ 100 MB/file), daily and total audio-minute budgets (`DAILY_BUDGET_MIN`, `TOTAL_BUDGET_MIN`) checked in D1 before every file step, so worst-case spend is arithmetic; over-budget files show as `skipped (budget)`, never as silent spend; the tiebreak is capped at 15% of a batch. Tradeoff: cost is a fixed per-clip overhead plus a per-minute rate, so very short clips (under ~23 s) exceed $0.003/min individually even though the aggregate holds.

**Kill switch.** `PROCESSING_ENABLED=false` makes uploads and analysis return a friendly 503 without a code change, alongside login, API and analyze rate limits.

**Batch fallback.** `BATCH_ENGINE=true` routes Workflow clips through the Gemini Batch API at half the token rates. The Batch API queue takes minutes per job with no SLA, so it is off by default and any batch failure or timeout falls back to the full sync ensemble, which is under the cost target on its own.

**Acoustic sidecar off by default.** Its thresholds (`packages/core/src/calibration.json` → `sidecar`) are provisional and come from synthetic conditions; they must be calibrated on the probe set before `ACOUSTIC_SIDECAR=true`. When it is off the container never starts and output is byte-identical to the two-engine system.

## Operations

| Task | How |
|---|---|
| Kill switch | `PROCESSING_ENABLED=false` (wrangler var) + deploy |
| Budget caps | `DAILY_BUDGET_MIN` (default 500) / `TOTAL_BUDGET_MIN` (default 2000) audio-minutes |
| Batch-rate Gemini | `BATCH_ENGINE=true` + deploy |
| Acoustic sidecar | `ACOUSTIC_SIDECAR=true` + deploy, only after calibrating |
| Rotate Gemini key | `npx wrangler secret put GEMINI_API_KEY` |
| Health / logs | `GET /api/health` · `npx wrangler tail` |
| Data deletion | per-batch Delete button (R2 + D1 rows); R2 lifecycle expiry after 30 days |

Sidecar image and its tests:

```bash
docker build -t callsift-sidecar apps/api/sidecar
docker build -t callsift-sidecar:test --target test apps/api/sidecar
docker run --rm -v "$PWD/eval/data:/fixtures" callsift-sidecar:test
```

Without Docker, the sidecar is a uv project (FastAPI, Python 3.12). ffmpeg must be on
`PATH`; without model files in `SIDECAR_MODELS` the model-dependent tests skip and
`/health` reports `ok: false`:

```bash
cd apps/api/sidecar
uv sync
uv run pyright && uv run pytest -q
SIDECAR_MODELS=/path/to/models uv run uvicorn server:app --port 8080
```

## Roadmap

- Submit one Gemini Batch job per dashboard batch so the queue latency is paid once, then make `BATCH_ENGINE=true` the default.
- Calibrate the sidecar thresholds on the probe set and enable it on the batch path.
- Re-run the probe evaluation with the generalised prompt and publish fresh numbers.
- Collect labelled support calls for per-field threshold and confidence calibration, then distil into a compact self-hosted classifier.
- Adversarial prompt-injection variants (emotional delivery, agent-voice injection, non-English).
- Confidence-ranked human review queue on top of the per-file diagnostics.

## License

[MIT](LICENSE)

<!-- SERIES:START -->
## Part of a series

Small, measured pieces of the agent stack. Each works alone and plugs into the next.

| | Repo | What it is |
|---|---|---|
| 📼 Tape | [`llm-replay-proxy`](https://github.com/issamYahiaoui/llm-replay-proxy) | Record real LLM API traffic once, replay it byte for byte in tests, in any language. |
| 🧰 Once | [`tool-once`](https://github.com/issamYahiaoui/tool-once) | Define an agent tool once in TypeScript; use it in every SDK and over MCP. |
| 🤺 Shootout | [`agent-harness-shootout`](https://github.com/issamYahiaoui/agent-harness-shootout) | The same ten agent tasks run through five harnesses, with trajectories, tokens, latency and success side by side. |
| 👣 Trail | [`agent-trajectory-evals`](https://github.com/issamYahiaoui/agent-trajectory-evals) | pytest assertions for what an agent did, not just what it said, with the score change posted on every pull request. |
| 📒 Ledger | [`agent-memory-ledger`](https://github.com/issamYahiaoui/agent-memory-ledger) | A memory service for agents where every write records why it happened and every recall shows its score. |
| **🎧 Callsift** | [`callsift`](https://github.com/issamYahiaoui/callsift) | Classify call recordings into a strict QA schema using several engines fused by deterministic rules, with reproducible evals. |
| 🚧 Gatekeeper | [`rag-pr-gate`](https://github.com/issamYahiaoui/rag-pr-gate) | A RAG service where no retrieval change merges without its effect on recall and citation correctness showing up on the pull request. |
| ✍️ Countersign | [`agent-tool-confirm`](https://github.com/issamYahiaoui/agent-tool-confirm) | Human approval for destructive agent tool calls, as a small library: the model cannot change the arguments between preview and execution. |
| ⏱️ Stopwatch | [`voice-latency-bench`](https://github.com/issamYahiaoui/voice-latency-bench) | How much latency does your voice agent framework add, and how do Arabic and English compare? |
| 📞 Caller | [`voice-agent-evals`](https://github.com/issamYahiaoui/voice-agent-evals) | Regression tests for voice agents with pre-recorded callers, so the same call is placed the same way every time. |
| 🔦 Beacon | [`agent-observability-grafana`](https://github.com/issamYahiaoui/agent-observability-grafana) | One Grafana stack for agents built on any SDK: collector rules that normalise each SDK's telemetry to the OpenTelemetry GenAI conventions, and dashboards built only on those names. |
| ✂️ Tailor | [`llm-context-fit`](https://github.com/issamYahiaoui/llm-context-fit) | Fit a conversation into a token budget without breaking it: tool results are cut by whole records, stay valid JSON, and say how much was removed. |
| 🧹 Thrift | [`prompt-cache-lint`](https://github.com/issamYahiaoui/prompt-cache-lint) | Find what breaks your prompt cache, offline, in CI, and put a price on it. |
| ⚖️ Verdict | [`llm-decide`](https://github.com/issamYahiaoui/llm-decide) | Ask a model a typed question and get probabilities, not prose. |
| 🚪 Open Door | [`ai-crawl-readiness`](https://github.com/issamYahiaoui/ai-crawl-readiness) | Can AI crawlers and answer engines actually read your site? One binary, one score, with evidence. |
| 🧱 Stack | [`agent-stack`](https://github.com/issamYahiaoui/agent-stack) | The whole series running together from one compose file. |
<!-- SERIES:END -->
