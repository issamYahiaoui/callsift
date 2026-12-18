// Durable batch orchestration on Cloudflare Workflows. This file only adapts the
// Workflow step API to `DurableSteps`; the sequencing lives in BatchRunService.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { buildContainer, LIMITS, type Env } from "./container";
import { BatchRunService, SkipFileError, type DurableSteps } from "./services/batch-run.service";
import { traceStep } from "./telemetry";
import type { BatchId } from "@callsift/core";

export type BatchParams = { batch_id: string };

const RETRY_POLICY = {
  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
  // Covers a batch-mode tiebreak's poll budget (330s) plus a full sync fallback.
  timeout: "10 minutes",
} as const;

/** A skipped file is already marked; retrying it would only spend budget checks. */
async function nonRetryableSkips<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SkipFileError) throw new NonRetryableError(e.message);
    throw e;
  }
}

function workflowSteps(step: WorkflowStep, env: Env): DurableSteps {
  // Step results are plain JSON (verdicts, refs, statuses); the cast only bridges
  // the generic to the Workflow's serializable-result constraint.
  type Json = Rpc.Serializable<unknown>;
  return {
    do: <T>(name: string, fn: () => Promise<T>, opts?: { retry?: boolean }) => {
      // Each attempt is one trace when telemetry is on (src/telemetry.ts).
      const traced = () => traceStep(env, { workflow: "BatchWorkflow", step: name }, fn);
      const callback = () => nonRetryableSkips(traced) as Promise<Json>;
      const run = opts?.retry ? step.do(name, RETRY_POLICY, callback) : step.do(name, callback);
      return run as Promise<unknown> as Promise<T>;
    },
    sleep: (name, ms) => step.sleep(name, ms),
  };
}

export class BatchWorkflow extends WorkflowEntrypoint<Env, BatchParams> {
  override async run(event: WorkflowEvent<BatchParams>, step: WorkflowStep) {
    const di = buildContainer(this.env);
    const runner = new BatchRunService({
      analysis: di.batchAnalysis,
      batches: di.repos.batches,
      files: di.repos.files,
      usage: di.repos.usage,
      storage: di.storage,
      audioJobs: di.audioJobs,
      chunk: LIMITS.workflowChunk,
    });
    await runner.run(event.payload.batch_id as BatchId, workflowSteps(step, this.env));
  }
}
