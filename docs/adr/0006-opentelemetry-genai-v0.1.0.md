# 6. OpenTelemetry traces with the GenAI conventions pinned to v0.1.0

Status: accepted

## Context

The goal is one trace per request, GenAI spans named `chat {model}`,
structured JSON logs that carry the trace id, and no telemetry unless the local
`obs` profile is up. The GenAI semantic conventions now live in
[`open-telemetry/semantic-conventions-genai`](https://github.com/open-telemetry/semantic-conventions-genai)
and are still experimental, so the version has to be pinned.

The Worker calls Gemini with plain `fetch` and Workers AI through its binding.
No SDK sits in that path, so nothing emits GenAI spans for us. The Workers
runtime has no Node OpenTelemetry SDK, but it does have a maintained
instrumentation library for the request, binding and fetch spans.

## Decision

- **Pinned version.** GenAI semantic conventions **v0.1.0**, specifically
  `docs/gen-ai/client-inference.md` at the `v0.1.0` tag.
- **Request spans.** [`@pydantic/otel-cf-workers`](https://www.npmjs.com/package/@pydantic/otel-cf-workers)
  wraps the fetch handler (`apps/api/src/telemetry.ts`). It creates the root
  `fetchHandler` span, the D1 and outbound fetch spans, and exports them over
  OTLP/HTTP. Cache API instrumentation is off because the Worker does not use it.
- **GenAI spans.** No SDK can produce these spans, so a decorator writes them:
  `TracedEngine` (`apps/api/src/adapters/traced-engine.ts`). It wraps any
  `AnalysisEngine` port in the composition root and writes one `CLIENT` span per
  model call, with:
  - `gen_ai.operation.name`: `chat` for Gemini and Llama. For Whisper it is
    `transcribe`, a custom value, because speech-to-text is not a chat call.
  - The span name `{gen_ai.operation.name} {gen_ai.request.model}`, so the LLM
    calls produce `chat {model}`.
  - `gen_ai.provider.name`: `gcp.gemini`, which is the well-known value for the
    AI Studio endpoint. Workers AI uses `cloudflare.workers_ai` and the fakes use
    `callsift.fake`; both are custom values.
  - `gen_ai.request.model`, `gen_ai.request.temperature` when set,
    `gen_ai.output.type=json`, and `server.address` for HTTP providers.
  - `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`, plus the
    `audio.input_tokens` and `reasoning.output_tokens` breakdowns when the
    provider reports them. Gemini's reasoning tokens count as output, because
    that is how they are billed.
  - `callsift.cost_usd`.
  - `error.type` and an `ERROR` status on a failed outcome.
- **Workflow steps.** The library instruments the fetch, scheduled, queue and
  email entries and Durable Objects, but not Workflows. `BatchWorkflow` runs
  each step body through `traceStep` (`apps/api/src/telemetry.ts`), which
  passes it to the library's `scheduled` entry: that entry registers the tracer,
  binds the config for this invocation and flushes the exporter, which is the
  part not worth writing again. The root span it opens is renamed
  `workflow.step {step}`, with `faas.trigger=other` and the Workflow and step
  names as `callsift.workflow.*` attributes; `faas.cron` stays, empty. Every step
  attempt is one trace, flushed before the step returns, because a Workflow can
  hibernate between steps and replays finished steps from storage.
- **Batch jobs.** When the batch engine is on, a clip's audio verdict comes from
  one provider job for the whole batch. `TracedBatchJobs` writes one
  `chat {model}` span per collected verdict in the step that reads the results,
  with the same attributes as a sync call and `callsift.batch_job=true`. The
  provider reports no per-request timing, so these spans have no duration.
- **Logs.** `apps/api/src/log.ts` writes one JSON object per line. Each line
  carries the `trace_id` and `span_id` of the active span when there is one.
- **Off by default.** Telemetry is on only when `OTEL_EXPORTER_OTLP_ENDPOINT` is
  set; `make obs` sets it for the compose `obs` profile. When it is unset the
  plain handler runs: no tracer provider is registered, global `fetch` is not
  patched, and nothing is exported.
- **Never recorded.** Prompts, audio, transcripts and verdicts are never
  recorded (the Opt-In content attributes stay off). Request and response
  headers are not captured, so the Gemini API key never reaches a span.

## Consequences

- One `/api/analyze-one` request gives one trace. It holds the request span, the
  D1 spans, and one GenAI span per engine call.
- The tests check both the span attributes and the off switch, using an
  in-memory exporter and a stub collector.
- A batch gives one trace per Workflow step. A `process:{file}` step holds the
  GenAI spans of that clip's engines; the batch job's audio calls sit in the
  `batch-audio:collect:{n}` step. Step traces have no D1 spans, because the
  Workflow's bindings are not wrapped by the library. If the library adds a
  Workflow entry, `traceStep` goes away.
- Metrics, the Grafana dashboard and `gen_ai.evaluation.result` events are
  derived from these spans in the collector: see
  [ADR 8](0008-genai-metrics-from-spans.md).
- When the conventions move past v0.1.0, the attribute names change in one file.
