# 9. One Gemini Batch job per dashboard batch, on by default

Status: accepted (supersedes [ADR 3](0003-batch-api-fallback.md))

## Context

The Gemini Batch API bills every token at half the sync rate, but each job
waits in a queue for minutes (measured: 2 to 4 minutes even for one request)
with no turnaround guarantee. ADR 3 submitted one single-request job per clip,
so a batch of 50 clips paid that wait 50 times, three clips at a time. That is
why the cheaper path stayed off.

## Decision

With `BATCH_ENGINE=true`, now the default, the Workflow sends the audio pass of
every clip in a dashboard batch to the Batch API as **one** job:

1. Check the budget for the whole batch first, since the job spends before any
   per-file check. Over budget: no job, the per-file path decides as before.
2. Upload each clip through the Files API (one retried step per clip), so the job
   body holds file references, not base64 audio, and stays small at 500 clips.
3. Submit one job whose requests carry the file id as `metadata.key`.
4. Poll it with durable sleeps: every 30 s for up to 30 minutes. A sleeping
   Workflow holds no compute and does not count against concurrency.
5. Collect the verdicts in slices of 100, so no step result nears the 1 MiB cap.
6. Run the per-file steps as before, handing each clip its batch verdict. The
   Whisper pass, the text vote and fusion are unchanged.

Every failure falls back per clip: a clip that could not be staged, a request
the job answered with an error, a missing key, a refused submission or a job
past the poll budget (cancelled best effort) all run on the sync audio engine,
and the batch error stays in that clip's engine metadata. The sequencing lives
in `BatchRunService` behind a small `DurableSteps` interface, so it is tested
without the Workflows runtime; `workflow.ts` only adapts the step API.

The tiebreak still runs as its own single-request batch job: it is capped at 15%
of a batch and needs the first pass's disagreement, so it cannot join the job.
The single-clip endpoint (`/api/analyze-one`) always runs sync.

## Consequences

A batch pays one queue wait instead of one per clip, at half the Gemini rates,
and turning the path on still cannot lose a clip. A dashboard batch now shows no
progress for the first few minutes while the job is queued. Uploaded files
expire on their own after 48 hours. Set `BATCH_ENGINE=false` for interactive
turnaround on small batches.
