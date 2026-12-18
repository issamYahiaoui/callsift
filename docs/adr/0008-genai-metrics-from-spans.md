# 8. GenAI metrics derived from spans in the collector

Status: accepted

## Context

The Worker writes one GenAI span per engine call (ADR 6). Those spans already hold
everything a dashboard needs: the model, the duration, the token counts, the cost
and the error type. What is missing is metrics, so latency, tokens, cost and error
rate can be graphed over time, and a way to put eval scores next to them.

`@pydantic/otel-cf-workers` exports traces only. The Workers runtime has no
OpenTelemetry metrics SDK, so recording metrics in the Worker would mean writing
our own metric exporter, and a second, hand-made copy of numbers the spans
already carry.

The eval harness (`eval/run_eval.py`) is a Python script with no dependencies.
It runs on a laptop or in a manual workflow, not inside the Worker.

## Decision

- **Metrics come from spans, in the collector.** `ops/otelcol-config.yaml`
  replaces the default collector config of `grafana/otel-lgtm` and adds the
  contrib `signal_to_metrics` connector. For every span with
  `gen_ai.operation.name` it records, using the GenAI semantic conventions
  v0.1.0 names:
  - `gen_ai.client.operation.duration` (histogram, seconds), by operation,
    provider, model and `error.type`;
  - `gen_ai.client.token.usage` (histogram), by the same attributes and
    `gen_ai.token.type` (`input` or `output`);
  - `callsift.gen_ai.cost` (sum, US dollars), which is not in the conventions.
- **One rule cannot add a constant attribute,** so input and output tokens are
  recorded as two metrics, and a `transform` processor sets `gen_ai.token.type`
  on each and gives them the convention's single name.
- **Delta to cumulative.** The connector emits delta sums and histograms;
  Prometheus stores cumulative ones, so the `deltatocumulative` processor sits
  between them.
- **Time to first token.** The engines call their providers without streaming,
  so the first token arrives with the whole response. The dashboard shows the
  operation duration under that name and says so, instead of a separate metric
  that would hold the same number.
- **Error rate.** The engines are the pipeline's tools. The error rate is the
  share of engine calls that carry `error.type`.
- **Request latency** comes from the span metrics Tempo already generates for
  the Worker's request spans.
- **Eval scores are events.** `eval/eval_events.py` sends one
  `gen_ai.evaluation.result` event per probe field and per variant (fused,
  audio engine alone, text vote alone) over OTLP/HTTP, with
  `gen_ai.evaluation.name`, `gen_ai.evaluation.score.value` and the commit of
  the run in `vcs.ref.head.revision`. The events land in Loki, and the same
  connector turns them into a `callsift.eval.score` gauge for the dashboard.
  It is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and the OpenTelemetry
  SDK is imported only then, so the harness stays dependency free.
- **Fake engines report token counts.** They return fixed, deterministic counts
  (audio tokens from the clip length, one token per transcript word) and zero
  cost, so the dashboard has data with no API key.
- **Dashboards are code.** `ops/grafana/dashboards/callsift.json` is mounted
  read-only and provisioned as Grafana's home dashboard.

## Consequences

- No new code in the Worker, and no metric names to keep in sync between the
  Worker and the dashboard: the collector rules and the dashboard both live in
  `ops/`.
- The metrics exist only where this collector config runs. Another backend
  needs the same connector rules, or its own way of deriving metrics from
  spans.
- `signal_to_metrics` and `deltatocumulative` are alpha components of the
  contrib collector. The image is pinned (`grafana/otel-lgtm:0.41.2`), and the
  CI `obs` job boots the stack, sends traffic and eval events, and fails if a
  dashboard metric is missing.
- Clips processed by the batch Workflow appear on the dashboard too (ADR 6).
  Verdicts from a provider batch job have no timing of their own: their spans
  carry `callsift.batch_job` and count for tokens and cost, but the duration rule
  leaves them out.
