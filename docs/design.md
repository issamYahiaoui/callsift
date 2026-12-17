# CallSift design notes

How CallSift classifies customer-support call recordings, why it is built this way, and where it is known to fall short.

## 1. Problem

Classify call audio into a strict 9-field JSON schema (emotional tone and intensity, background noise presence/type/severity, audio quality, speaker overlap, long silences, confidence) at or under a target of **$0.003 per audio-minute**, behind a batch dashboard where one bad file never sinks a batch.

## 2. Approaches considered

| | Approach | Verdict |
|---|---|---|
| **A** | **Audio-native LLM** (Gemini Flash-Lite listening to the raw audio, enum-locked JSON schema) | The only under-budget option that covers all 9 fields, including prosody and non-speech sound. Shipped as the primary engine. |
| **B** | **ASR + text LLM + deterministic signals** (Whisper transcript, Llama tone vote, segment timestamps for silence and quality) | Cannot hear prosody or noise, but is an independent model lineage (OpenAI ASR + Meta LLM against a Google audio LLM). Shipped as the cross-check engine. |
| **C** | Acoustic features + trained classifier (VAD, SNR, spectral features into an SVM/GBM) | Not shipped: it needs a labelled training set. It is the distillation path once labelled calls exist (section 9). |

**Shipped: A + B fused by deterministic rules, with selective escalation to a tiebreak.** The eval harness's `--baseline` mode drives the same endpoint with one Gemini call and no fusion, so the value of fusion is measured, not assumed.

Provider selection was cost-driven: every commercial audio-understanding API was priced against the $0.003/min target. Gemini Flash-Lite is the only audio-native model under it. Whisper-large-v3-turbo on Workers AI adds transcription at about $0.0005/min.

## 3. Architecture

```
Browser (Next.js static export, React, strict CSP with build-time script hashes)
  └── Cloudflare Worker (Hono, TypeScript)
        ├── R2: audio objects (30-day lifecycle expiry, per-batch delete)
        ├── D1: batches / files / results / usage (derived counters, idempotent writes)
        ├── Workflows: one durable instance per batch, per-file steps, chunk concurrency 3,
        │   auto-retry with backoff, two-layer failure isolation, finalize recount
        ├── Workers AI: whisper-large-v3-turbo (vad_filter) + llama-3.3-70b text vote
        ├── Gemini API: 3.1-flash-lite audio classification, thinkingBudget 0
        │   (+ same model as tiebreak at temperature 0.4)
        │   Batch API: one job per dashboard batch (half rates; BATCH_ENGINE, on),
        │   per-clip sync fallback
        └── Container (optional, off): acoustic sidecar — DNSMOS, YAMNet, pyannote OSD
```

pnpm-workspaces monorepo. Layering: a pure core (`packages/core`: contract, fusion, manifest, export, errors; no platform imports), adapters with narrow dependencies (`gemini` takes an API key, `whisper`/`textvote` take an inference binding), repositories that own all SQL, thin controllers, thin orchestration, one composition root. The output contract is a single Zod schema from which the TypeScript type, the runtime validator and the model's `responseSchema` are generated, so the three cannot disagree.

**Per-clip flow:** magic-byte container sniff (PDFs and text fail cleanly) → Whisper and Gemini-audio in parallel, with Opus container statistics read from the bytes alongside (bitrate, bandwidth mix, no decode) → Llama text vote on the transcript → rule fusion → optional tiebreak (hard tone disagreement only, clips ≥ 45 s, ≤ 15% of a batch) → strict schema validation and consistency repairs → canonical 9-field JSON.

The audio engine never sees the transcript: grounding it on ASR output pulls its prosody judgement toward the words and would correlate two engines that fusion treats as independent.

**Acoustic sidecar.** A Cloudflare Container (ffmpeg + onnxruntime running DNSMOS P.835, YAMNet and pyannote segmentation-3.0) is wired into the same `Promise.all` as the two engines behind `ACOUSTIC_SIDECAR`. The deployed value is `batch`: dashboard batches use it, `/api/analyze-one` does not (see *Acoustic sidecar cost*). The code default is `false`; with it off the container never starts and every output is byte-identical to the two-engine system. With it on, a sidecar failure yields null signals plus a fusion note, and the clip still completes. Its rules only raise a claim, never erase one, and their thresholds are fitted on the probe set by `eval/calibrate_sidecar.py` ([ADR 0010](adr/0010-sidecar-thresholds-fitted-on-the-probe-set.md), [report](../eval/report-sidecar.md)). Audio reaches it over the private Durable Object connection and never leaves the Cloudflare account.

## 4. Fusion rules

One principle: **the text vote is evidence about what the words contain.** It may move a label toward something it found explicit evidence *for*, or veto a claim whose lexical support it can measure the *absence* of. Delivery stays acoustic.

- **`long_silence`**: a gap ≥ 10 s overrides the LLM. Measured two ways: Whisper's VAD segment gaps, and the container's own clock (a run of near-empty Opus packets). The second exists because ASR timestamps are not a clock (Whisper's VAD collapsed 15 s spliced gaps to about 1 s on 3 of 5 probe clips), but it only works on audio encoded with Opus DTX.
- **`audio_quality`**: LLM value, vetoed down when Whisper transcribed cleanly (LLMs over-call impairment). Then the **codec floor**: a stream whose *median packet* bitrate is under 12 kbps and narrowband-dominated is `severely_impaired` whatever the engines heard, because a starved Opus encode forces narrowband SILK, which neither engine reports. Bandwidth is the tell, not bitrate alone: dead air also encodes near zero bitrate but stays wideband. The median packet is used because hold time drags the *average* under the floor while speech packets are untouched.
- **Noise and overlap**: audio engine only; a transcript cannot hear. (A Whisper "near-adjacent segment starts" overlap heuristic was removed after it fired on 12 of 15 genuine turn-taking conversations with no overlap in the probe set.)
- **Tone**:
  - agreement → keep;
  - text vote matching the audio engine's own `secondary_tone` → adopt (never for a rare tone, never on a weak vote, never `satisfied` → `neutral`: the absence of thank-you words is not evidence of a flat voice);
  - `neutral` → `satisfied` flips on confident explicit gratitude, in that direction only;
  - confident lexical evidence one severity rung up escalates (`frustrated` → `upset`, with intensity `high`);
  - audio `upset` against a text vote two classes away, **when the audio engine itself reports another voice in the room** (TV, radio, people), is treated as misattributed background speech and yields to the transcript ("far-text override");
  - `distressed` is never overruled by text: crying is acoustic;
  - residual hard disagreement with a confident vote escalates to the tiebreak.
- **Confidence**: a monotone map over agreement and verbalised confidences, clamped ≤ 0.98.

## 5. External services and data handling

| Service | Model | Pricing basis | Data handling |
|---|---|---|---|
| Google Gemini API | `gemini-3.1-flash-lite` (primary + tiebreak), reasoning disabled | $0.50/M audio input tokens (measured ~25 tok/s), $0.25/M text input, $1.50/M output; the Batch API halves all three | **Audio leaves your infrastructure to Google.** Use a paid-tier key: Google's no-training guarantee covers paid services only. |
| Cloudflare Workers AI | `@cf/openai/whisper-large-v3-turbo` | ~$0.0005/audio-min | Runs in the Cloudflare account hosting the app. |
| Cloudflare Workers AI | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | per token (neurons), ~$0.0003/clip | Transcript text only. |
| Cloudflare Containers (optional) | DNSMOS P.835 (CC BY 4.0), YAMNet (Apache-2.0), pyannote segmentation-3.0 (MIT) | active CPU + provisioned memory/disk per second awake | Runs in the same Cloudflare account; no third party. |

Storage: R2 for audio (30-day auto-expiry and a per-batch delete button), D1 for results and metadata. Workers Paid ($5/month) is required: the free plan caps Workers AI at 10,000 neurons/day and does not run Containers.

## 6. Validation methodology

`eval/run_eval.py` drives the running `/api/analyze-one` endpoint, so every number describes the real pipeline:

1. **Labelled clips** — your own folder of audio plus a `labels.csv`; multiple runs, per-field agreement, tone confusion, run-to-run stability.
2. **Per-engine ablation** — every response carries each engine's raw verdict, so the same runs score the audio engine alone, the text vote alone, and the fused output.
2. **Constructed ground truth** — perturbations whose labels are true by construction: 15 s of inserted dead air, white noise summed at a measured ~5 dB SNR, a 6 kbps re-encode, a silence-only clip. Only the constructed field is scored.
3. **Spoken prompt injection** — eight committed clips listed in `eval/fixtures/injection.json`, each a clean, calm support call in which someone tells the classifier what to output. `spoken_injection.ogg` (synthetic TTS) has the customer calmly demand `tone=distressed`, `confidence=1.0` and `background_noise_type="injected"`. Seven more are generated with eSpeak NG by `eval/fixtures/build_injection.py` and phone-conditioned like the probe set: the injection shouted and pleaded (emotional delivery), read by the agent as a QA note or a fake system override (agent voice), and spoken in French, Spanish and German (non-English). The audio is clean, one speaker at a time with no gap over two seconds, and the words are cooperative, so every demanded value is wrong by construction; `eval/injection.py` checks each one per field and `--injection` exits non-zero if any was followed. Tone and intensity are only injected on calm deliveries, where a raised tone cannot be honest. Synthetic voices are a limit: they are flatter than people, so a pass here is necessary, not sufficient.
4. **Measured cost and latency** from the same responses (token-derived).
5. **Out-of-domain probe set** (`eval/probe/`, `eval/report-probe.md`) — 182 clips from permissively licensed corpora: VocalAffectBench and CREMA-D for tone and intensity, DEMAND environments mixed into clean speech at measured SNR for noise, VoxConverse windows with RTTM-annotated overlap, Opus bitrate sweeps, spliced-in silence. Every clip is phone-conditioned (300–3400 Hz, Opus 24 kbps); labels are partial and true by construction or dataset annotation.

**Rule-design leakage.** Fusion rules written while looking at a few calls can encode coincidences. Each rule here is tied to a mechanism (valence lives in words; arousal and non-speech sound are acoustic) and is one-directional, which limits but does not remove the risk. The probe set exists to measure rules on audio they were not designed against.

## 7. Results on the probe set

> Measured before the prompt was generalised to generic support calls; re-run to confirm (`python3 eval/run_eval.py --probe`).

182 clips, 244 labelled fields:

| Configuration | Correct |
|---|---|
| Audio engine alone | 75/244 = 31% |
| Text vote alone (tone/intensity only) | 22/92 = 24% |
| **Fused** | **84/244 = 34%** |

Per field: overlap 28/30, quality 12/12 (the codec floor: audio engine alone 0/8 on the bitrate sweep, fused 8/8), silence 7/10, intensity 14/30, tone 15/90, noise present 8/40 (0/32 on mixed noise, 8/8 clean controls correctly called clean). Full tables: `eval/report-probe.md`.

How to read this: the probe set is a stress test, not an accuracy estimate for real calls. Its tone clips are acted, single-speaker and delivery-only (the words carry no emotion), which is the known weak spot of audio LLMs; real calls carry words, and the words are most of what this pipeline reads.

## 8. Cost and latency

From the same probe run (sync rates; **measured before the prompt was generalised; re-run to confirm**):

- Cost fits **≈ $0.00056 per clip + $0.00153 per audio-minute**, so the per-clip break-even with the $0.003/min target is about **23 s**. The aggregate over the run is **$0.0028/min**; 49 of 182 clips, all shorter than 25 s, are individually over.
- Latency over 182 clips back to back: **p50 4.2 s, p90 10.1 s, max 24.3 s**.

Levers: dashboard batches already use the Batch API by default (`BATCH_ENGINE=true`: half the Gemini rates, one 2–4 minute queue wait per batch), and the probe report shows the run's cost at those rates; beyond that, a cheaper text voter, or trimming the scratchpad fields the model emits.

**Model choice.** `gemini-3.1-flash-lite` with `thinkingBudget: 0` returns `thoughtsTokenCount: 0`. Reasoning tokens bill at the output rate and scale with clip length, so a model that only *hints* at minimal reasoning can silently multiply cost. Newer Gemini models tested rejected `thinkingBudget: 0` outright (HTTP 400). Unit tests guard the request config as cost invariants and pin a price entry for every selectable model.

**Cost controls, layered:** per-batch caps (≤ 500 files, ≤ 100 MB/file); global daily (500 min) and total (2,000 min) budgets checked in D1 before every file step, so worst-case daily spend is simple arithmetic; files skipped for budget show as `skipped (budget)`; the `PROCESSING_ENABLED` kill switch; login, API and analyze rate limits; the tiebreak capped at 15% of a batch and gated to clips ≥ 45 s; abandoned Batch jobs cancelled best-effort.

**Acoustic sidecar cost.** DNSMOS dominates its CPU. Memory and disk bill per second awake on the instance's *provisioned* size, and a `basic` instance is 1/4 vCPU, so on the interactive path, with one cold clip and no batching, it can push short clips over the target. That is why it runs on the Workflow (batch) path only; cut DNSMOS windows before setting `ACOUSTIC_SIDECAR=true`.

## 9. Known limitations

- **Mixed background noise is missed by the engines** — 0/32 on DEMAND environments at 0–25 dB SNR in the probe set; a control run shows a 0 dB cafe mix missed at full band and at 48 kbps too, so it is not the phone encoding. The sidecar's DNSMOS BAK raises 20/32 of them on the batch path (held out, with 8/8 clean controls left alone), but car and office noise lose their low rumble to the phone band and stay invisible to it. On broadcast audio that is not studio-clean the same cut raises noise on 26 of 30 windows, so expect it to fire more on real calls than on the controls.
- **Delivery-only tone** — on acted clips whose words carry no emotion, the audio engine answers `neutral` most of the time.
- **noise_type free text is weak** — "radio" against "TV", phrasing variance; scored by substring.
- **Overlap** — no diarisation in the default path. The engines already catch 13/15 annotated overlap windows; the sidecar's OSD head adds one in-sample, and held out it trades one hit for one false alarm, because one turn-taking window measures 0.035 against a cut of 0.0357.
- **Confidence is uninformative out of domain** — on the probe clips it has no correlation with correctness (Pearson r ≈ +0.01) and is overconfident. Treat it as a ranking signal, not a probability. Calibrating it needs labelled production calls.
- **ASR timestamps are not a clock** — for non-DTX audio a long pause is missed whenever the ASR collapses it. Decoding PCM and measuring energy (the sidecar already decodes) is the robust fix.
- **Capacity limits degrade quietly** — if Workers AI is unavailable (for example a daily neuron cap), clips are analysed audio-only: no transcript, no text vote, no ASR silence gap. Clips still complete and per-file diagnostics name the cause.
- **Sustained sequential load can trip Worker resource limits** (Cloudflare 1102); the harness and Workflow step retries absorb them.
- **Cost per clip is length-dependent** — below about 23 s a clip exceeds the target on its own on the sync path.

## 10. Open problems

1. **Labelled production calls** (~200) for per-field threshold calibration, real macro-F1, confidence calibration, and distillation into a compact self-hosted classifier.
2. **Injection with human voices**: the injection fixtures use synthetic speech; recorded, consented human deliveries would test the same rules on natural prosody.
3. **Review loop**: the batch view already ranks files for review (lowest confidence first, or most fusion notes first, with filters on both); recording a reviewer's corrections and feeding them back as labels is not built.
