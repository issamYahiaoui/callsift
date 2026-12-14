# 3. Gemini Batch API as an opt-in with a synchronous fallback

Status: superseded by [ADR 9](0009-one-batch-job-per-dashboard-batch.md)

## Context

The Gemini Batch API bills at half the token rate but queues each job for minutes
with no SLA. The synchronous path is already under the cost target on its own.

## Decision

`BATCH_ENGINE=true` routes Workflow clips through the Batch API. Any batch error
or timeout falls back to the full synchronous ensemble for that clip, and the
original batch error is kept in the engine metadata so the diagnostics show
which rate was billed. It is off by default; the interactive single-clip path
always runs synchronously.

## Consequences

Batch turnaround stays interactive by default, and turning the cheaper path on
cannot lose a clip. Submitting one Batch job per clip pays the queue latency per
clip; one job per dashboard batch would avoid that.
