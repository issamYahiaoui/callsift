// Durable batch orchestration. Two-layer failure isolation:
//   inner — a file's own errors are recorded and the batch continues
//   outer — a step that exhausts retries is caught, recorded, and the batch continues
// Business logic lives in the services; this file only sequences and retries.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { buildContainer, LIMITS, type Container, type Env } from "./container";
import { TIEBREAK_BATCH_FRACTION } from "@callsift/core";
import { friendlyError, isPreMarked, isTransient } from "@callsift/core";
import type { PlannedFile } from "@callsift/core";
import type { BatchId } from "@callsift/core";

export type BatchParams = { batch_id: string };

const RETRY_POLICY = {
  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
  // Covers the batch-engine poll budget (150s) plus a full sync fallback.
  timeout: "10 minutes",
} as const;
const FINAL_ATTEMPT = 3; // retries.limit 2 → the 3rd run is the last

export class BatchWorkflow extends WorkflowEntrypoint<Env, BatchParams> {
  override async run(event: WorkflowEvent<BatchParams>, step: WorkflowStep) {
    const batchId = event.payload.batch_id;
    const di = buildContainer(this.env);

    const files = await step.do("plan", () => di.repos.files.listUploaded(batchId));
    const tiebreakCap = Math.max(1, Math.ceil(files.length * TIEBREAK_BATCH_FRACTION));

    for (let i = 0; i < files.length; i += LIMITS.workflowChunk) {
      const chunk = files.slice(i, i + LIMITS.workflowChunk);
      // Cost invariant: files in a chunk run concurrently, so a single per-chunk read
      // would let the whole chunk escalate on the same stale count. Hand out at most
      // (cap - spent) permits and let the rest of the chunk skip escalation.
      const spent = await di.repos.batches.countTiebreaks(batchId);
      let permits = Math.max(0, tiebreakCap - spent);

      const outcomes = await Promise.allSettled(
        chunk.map((file) => {
          const allowTiebreak = permits > 0;
          if (allowTiebreak) permits--;
          return step.do(`process:${file.name}`, RETRY_POLICY, () =>
            processFile(di, batchId, file, allowTiebreak),
          );
        }),
      );

      await Promise.all(
        outcomes.map(async (outcome, j) => {
          if (outcome.status === "rejected" && !isPreMarked(String(outcome.reason))) {
            // Guarded: a D1 blip here must not abort the run and strand the batch.
            await di.repos.files
              .markError(chunk[j].id, "workflow", friendlyError(String(outcome.reason)))
              .catch(() => {
                /* finalize recounts from the file rows anyway */
              });
          }
        }),
      );
    }

    await step.do("finalize", () => di.repos.batches.finalize(batchId));
  }
}

async function processFile(
  di: Container,
  batchId: BatchId,
  file: PlannedFile,
  allowTiebreak: boolean,
): Promise<void> {
  const attempt = await di.repos.files.markProcessing(file.id);
  const isFinalAttempt = attempt >= FINAL_ATTEMPT;

  const budget = await di.repos.usage.check(60);
  if (!budget.allowed) {
    await di.repos.files.markSkipped(file.id, budget.reason ?? "budget reached");
    throw new NonRetryableError(`budget: ${budget.reason}`); // pre-marked; outer layer skips it
  }

  const bytes = await di.storage.get(file.storageKey);
  if (!bytes) {
    await di.repos.files.markError(
      file.id,
      "fetch",
      "Audio file was not found in storage (upload may have failed).",
    );
    return;
  }

  // BATCH_ENGINE=true routes Gemini through the Batch API (half rates, ~4 min
  // measured queue latency per job); default sync keeps evaluation batches
  // interactive. Any batch failure falls back to the full sync ensemble.
  const analysis = await di.analysis.analyze(bytes, file.name, {
    allowTiebreak,
    audioVia: di.batchEngineEnabled ? "batch" : "sync",
  });

  // A transient audio-engine outage still yields a degraded result (acoustic fields
  // undetermined). Retry for a full-fidelity answer; accept degradation only at the end.
  if (analysis.ok && analysis.audioEngineTransient && !isFinalAttempt) {
    throw new Error("transient: audio engine outage, retrying for a full-fidelity result");
  }

  if (!analysis.ok) {
    if (isTransient(analysis.error ?? "") && !isFinalAttempt)
      throw new Error(`transient: ${analysis.error}`);
    await di.repos.files.markError(
      file.id,
      analysis.errorStage ?? "analyze",
      friendlyError(analysis.error ?? "analysis failed"),
    );
    return;
  }

  await di.repos.files.saveResult({
    fileId: file.id,
    batchId,
    result: analysis.result!,
    resultJson: analysis.resultJson!,
    engines: analysis.engines,
    agreement: analysis.agreement ?? null,
    tiebreakUsed: analysis.tiebreakUsed,
    language: analysis.language ?? null,
    timings: analysis.timings,
    costUsd: analysis.costUsd,
    notes: analysis.notes,
  });
  await di.repos.files.markDone(file.id, analysis.durationSec);
}
