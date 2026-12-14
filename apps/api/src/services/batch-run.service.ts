// Runs one dashboard batch, step by step. The durable runtime (a Cloudflare
// Workflow in production, a plain loop in tests) is behind `DurableSteps`, so
// this file holds the sequencing and none of the platform.
//
// Two-layer failure isolation:
//   inner: a file's own errors are recorded and the batch continues
//   outer: a step that exhausts retries is caught, recorded, and the batch continues
import {
  friendlyError,
  isPreMarked,
  isTransient,
  TIEBREAK_BATCH_FRACTION,
  type AudioBatchJobs,
  type AudioStorage,
  type AudioVerdict,
  type BatchId,
  type BatchJobStatus,
  type BatchRepository,
  type EngineOutcome,
  type FileRepository,
  type PlannedFile,
  type Staged,
  type UsageRepository,
} from "@callsift/core";
import { mimeFor, type AnalysisService } from "./analysis.service";

/** The durable-execution primitives the batch needs. Step names must be unique per run. */
export interface DurableSteps {
  /** Run once and persist the result; `retry` gives the per-file retry policy. */
  do<T>(name: string, fn: () => Promise<T>, opts?: { retry?: boolean }): Promise<T>;
  /** Wait without holding compute. */
  sleep(name: string, ms: number): Promise<void>;
}

/** Thrown when a file was already marked skipped; the step must not be retried. */
export class SkipFileError extends Error {}

export type BatchRunDeps = {
  analysis: AnalysisService;
  batches: BatchRepository;
  files: FileRepository;
  usage: UsageRepository;
  storage: AudioStorage;
  /** Present when BATCH_ENGINE is on: one provider batch job per dashboard batch. */
  audioJobs?: AudioBatchJobs;
  /** Concurrent per-file steps. */
  chunk: number;
};

/** The per-file retry policy runs three times; the third run is the last. */
export const FINAL_ATTEMPT = 3;
/** Same per-clip estimate the per-file budget check uses. */
const ESTIMATED_SEC_PER_CLIP = 60;
/** Measured queue wait is 2 to 4 minutes per job; give it room, then fall back to sync. */
export const BATCH_POLL_INTERVAL_MS = 30_000;
export const BATCH_MAX_POLLS = 60;
/** Verdicts per collect step, so one step result stays far under the 1 MiB step cap. */
export const COLLECT_SLICE = 100;

export class BatchRunService {
  constructor(private readonly deps: BatchRunDeps) {}

  async run(batchId: BatchId, steps: DurableSteps): Promise<void> {
    const { files: fileRepo, batches } = this.deps;
    const files = await steps.do("plan", () => fileRepo.listUploaded(batchId));
    const tiebreakCap = Math.max(1, Math.ceil(files.length * TIEBREAK_BATCH_FRACTION));
    const batchAudio = await this.batchAudioPass(files, steps);

    for (let i = 0; i < files.length; i += this.deps.chunk) {
      const chunk = files.slice(i, i + this.deps.chunk);
      // Cost invariant: files in a chunk run concurrently, so a single per-chunk read
      // would let the whole chunk escalate on the same stale count. Hand out at most
      // (cap - spent) permits and let the rest of the chunk skip escalation.
      const spent = await batches.countTiebreaks(batchId);
      let permits = Math.max(0, tiebreakCap - spent);

      const outcomes = await Promise.allSettled(
        chunk.map((file) => {
          const allowTiebreak = permits > 0;
          if (allowTiebreak) permits--;
          return steps.do(
            `process:${file.name}`,
            () => this.processFile(batchId, file, allowTiebreak, batchAudio.get(file.id)),
            { retry: true },
          );
        }),
      );

      await Promise.all(
        outcomes.map(async (outcome, j) => {
          if (outcome.status === "rejected" && !isPreMarked(String(outcome.reason))) {
            // Guarded: a D1 blip here must not abort the run and strand the batch.
            await fileRepo
              .markError(chunk[j]!.id, "workflow", friendlyError(String(outcome.reason)))
              .catch(() => {
                /* finalize recounts from the file rows anyway */
              });
          }
        }),
      );
    }

    await steps.do("finalize", () => batches.finalize(batchId));
  }

  /**
   * One Batch API job for every clip of the batch, so the queue wait is paid
   * once. Returns the verdict per file id; a file missing from the map (not
   * staged, job failed, timed out) runs on the sync engine like any other clip.
   */
  private async batchAudioPass(
    files: PlannedFile[],
    steps: DurableSteps,
  ): Promise<Map<string, EngineOutcome<AudioVerdict>>> {
    const verdicts = new Map<string, EngineOutcome<AudioVerdict>>();
    const jobs = this.deps.audioJobs;
    if (!jobs || files.length === 0) return verdicts;

    // Tokens are spent when the job runs, before any per-file budget check, so
    // check the whole batch up front. Over budget: the per-file path decides.
    const budget = await steps.do("batch-audio:budget", () =>
      this.deps.usage.check(ESTIMATED_SEC_PER_CLIP * files.length),
    );
    if (!budget.allowed) return verdicts;

    const staged: { file: PlannedFile; ref: string }[] = [];
    for (let i = 0; i < files.length; i += this.deps.chunk) {
      const chunk = files.slice(i, i + this.deps.chunk);
      const refs = await Promise.all(
        chunk.map((file) =>
          steps.do(`stage:${file.name}`, () => this.stage(jobs, file), { retry: true }),
        ),
      );
      refs.forEach((ref, j) => {
        if (ref.ok) staged.push({ file: chunk[j]!, ref: ref.value });
      });
    }
    if (staged.length === 0) return verdicts;

    const job = await steps.do("batch-audio:submit", () =>
      jobs.submit(
        staged.map(({ file, ref }) => ({ key: file.id, ref, mimeType: mimeFor(file.name) })),
      ),
    );
    if (!job.ok) return verdicts;

    const status = await this.waitFor(jobs, job.value, steps);
    if (status.state !== "succeeded") {
      if (status.state === "running") {
        await steps.do("batch-audio:cancel", () => jobs.cancel(job.value));
      }
      return verdicts;
    }

    const keys = staged.map(({ file }) => file.id as string);
    for (let i = 0; i < keys.length; i += COLLECT_SLICE) {
      const slice = keys.slice(i, i + COLLECT_SLICE);
      const results = await steps.do(`batch-audio:collect:${i / COLLECT_SLICE}`, () =>
        jobs.results(job.value, slice),
      );
      for (const key of slice) {
        const outcome = results[key];
        if (outcome) verdicts.set(key, outcome);
      }
    }
    return verdicts;
  }

  private async stage(jobs: AudioBatchJobs, file: PlannedFile): Promise<Staged<string>> {
    const bytes = await this.deps.storage.get(file.storageKey);
    if (!bytes) return { ok: false, error: "audio not found in storage" };
    return jobs.stage({ bytes, mimeType: mimeFor(file.name) });
  }

  private async waitFor(
    jobs: AudioBatchJobs,
    job: string,
    steps: DurableSteps,
  ): Promise<BatchJobStatus> {
    let status: BatchJobStatus = { state: "running" };
    for (let i = 0; i < BATCH_MAX_POLLS && status.state === "running"; i++) {
      await steps.sleep(`batch-audio:wait:${i}`, BATCH_POLL_INTERVAL_MS);
      status = await steps.do(`batch-audio:poll:${i}`, () => jobs.status(job));
    }
    return status;
  }

  private async processFile(
    batchId: BatchId,
    file: PlannedFile,
    allowTiebreak: boolean,
    batchAudio: EngineOutcome<AudioVerdict> | undefined,
  ): Promise<void> {
    const { files, usage, storage, analysis } = this.deps;
    const attempt = await files.markProcessing(file.id);
    const isFinalAttempt = attempt >= FINAL_ATTEMPT;

    const budget = await usage.check(ESTIMATED_SEC_PER_CLIP);
    if (!budget.allowed) {
      await files.markSkipped(file.id, budget.reason ?? "budget reached");
      throw new SkipFileError(`budget: ${budget.reason}`); // pre-marked; outer layer skips it
    }

    const bytes = await storage.get(file.storageKey);
    if (!bytes) {
      await files.markError(
        file.id,
        "fetch",
        "Audio file was not found in storage (upload may have failed).",
      );
      return;
    }

    const result = await analysis.analyze(bytes, file.name, { allowTiebreak, batchAudio });

    // A transient audio-engine outage still yields a degraded result (acoustic fields
    // undetermined). Retry for a full-fidelity answer; accept degradation only at the end.
    if (result.ok && result.audioEngineTransient && !isFinalAttempt) {
      throw new Error("transient: audio engine outage, retrying for a full-fidelity result");
    }

    if (!result.ok) {
      if (isTransient(result.error ?? "") && !isFinalAttempt)
        throw new Error(`transient: ${result.error}`);
      await files.markError(
        file.id,
        result.errorStage ?? "analyze",
        friendlyError(result.error ?? "analysis failed"),
      );
      return;
    }

    await files.saveResult({
      fileId: file.id,
      batchId,
      result: result.result!,
      resultJson: result.resultJson!,
      engines: result.engines,
      agreement: result.agreement ?? null,
      tiebreakUsed: result.tiebreakUsed,
      language: result.language ?? null,
      timings: result.timings,
      costUsd: result.costUsd,
      notes: result.notes,
    });
    await files.markDone(file.id, result.durationSec);
  }
}
