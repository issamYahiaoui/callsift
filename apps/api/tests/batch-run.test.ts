// The batch Workflow's sequencing, driven through BatchRunService with an
// in-memory step runner, in-memory repositories and the fake engines. It shows
// that BATCH_ENGINE submits ONE provider job per dashboard batch, and that any
// clip the job cannot answer falls back to the sync engine on its own.
import { describe, expect, it } from "vitest";
import type {
  AudioBatchJobs,
  AudioStorage,
  AudioVerdict,
  BatchId,
  BatchJobStatus,
  BatchRepository,
  EngineInput,
  EngineOutcome,
  FileId,
  FileRepository,
  PlannedFile,
  SaveResultInput,
  Staged,
  StagedClip,
  UsageRepository,
} from "@callsift/core";
import {
  FakeAcousticEngine,
  FakeAudioBatchJobs,
  FakeAudioEngine,
  FakeTextEngine,
} from "../src/adapters/fake";
import { AnalysisService } from "../src/services/analysis.service";
import {
  BATCH_MAX_POLLS,
  BatchRunService,
  COLLECT_SLICE,
  type DurableSteps,
} from "../src/services/batch-run.service";

const BATCH = "b_1" as BatchId;

/** A distinct, valid-looking Ogg clip per index (the fakes only fingerprint bytes). */
function clip(i: number): Uint8Array {
  const bytes = new Uint8Array(4000 + i * 37);
  bytes.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
  for (let j = 4; j < bytes.length; j++) bytes[j] = (i * 31 + j * 7) % 251;
  return bytes;
}

/** Runs each step once, in order, and records its name; sleeps are instant. */
class InMemorySteps implements DurableSteps {
  readonly names: string[] = [];
  readonly sleeps: string[] = [];

  async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (this.names.includes(name)) throw new Error(`duplicate step name: ${name}`);
    this.names.push(name);
    // A step result is persisted as JSON: make sure every result survives that.
    return JSON.parse(JSON.stringify((await fn()) ?? null)) as T;
  }

  async sleep(name: string): Promise<void> {
    this.sleeps.push(name);
  }
}

/** Counts sync audio calls, so a test can see which clips fell back. */
class CountingAudio extends FakeAudioEngine {
  readonly calls: Uint8Array[] = [];
  override run(input: EngineInput): Promise<EngineOutcome<AudioVerdict>> {
    this.calls.push(input.bytes);
    return super.run(input);
  }
}

/** The fake job runner with counters and switchable failures. */
class ScriptedJobs implements AudioBatchJobs {
  private readonly inner = new FakeAudioBatchJobs();
  readonly submitted: StagedClip[][] = [];
  cancelled = 0;
  failSubmit = false;
  neverFinish = false;
  failedKeys = new Set<string>();

  stage(input: { bytes: Uint8Array; mimeType: string }): Promise<Staged<string>> {
    return this.inner.stage(input);
  }
  async submit(clips: StagedClip[]): Promise<Staged<string>> {
    this.submitted.push(clips);
    return this.failSubmit ? { ok: false, error: "quota exceeded" } : this.inner.submit(clips);
  }
  async status(): Promise<BatchJobStatus> {
    return this.neverFinish ? { state: "running" } : { state: "succeeded" };
  }
  async results(job: string, keys: string[]) {
    const out = await this.inner.results(job, keys);
    for (const key of this.failedKeys) {
      if (key in out)
        out[key] = { ok: false, error: "gemini batch request error: 500", ms: 0, costUsd: 0 };
    }
    return out;
  }
  async cancel(): Promise<void> {
    this.cancelled++;
  }
}

function world(fileCount: number, opts: { jobs?: AudioBatchJobs; budgetOk?: boolean } = {}) {
  const files: PlannedFile[] = Array.from({ length: fileCount }, (_, i) => ({
    id: `f_${i}` as FileId,
    name: `call_${i}.ogg`,
    storageKey: `k/${i}`,
  }));
  const blobs = new Map(files.map((f, i) => [f.storageKey, clip(i)]));
  const saved = new Map<string, SaveResultInput>();
  const status = new Map<string, string>();
  const budgetChecks: number[] = [];

  const fileRepo = {
    listUploaded: async () => files,
    markProcessing: async (id: FileId) => (status.set(id, "processing"), 1),
    markDone: async (id: FileId) => void status.set(id, "done"),
    markError: async (id: FileId) => void status.set(id, "error"),
    markSkipped: async (id: FileId) => void status.set(id, "skipped"),
    saveResult: async (input: SaveResultInput) => void saved.set(input.fileId, input),
  } as unknown as FileRepository;
  const batches = {
    countTiebreaks: async () => 0,
    finalize: async () => "done",
  } as unknown as BatchRepository;
  const usage: UsageRepository = {
    check: async (sec) => {
      budgetChecks.push(sec);
      return opts.budgetOk === false && sec > 60
        ? { allowed: false, reason: "daily processing budget reached" }
        : { allowed: true };
    },
    record: async () => {},
    today: async () => ({ audioMin: 0, costUsd: 0, dailyCapMin: 0 }),
  };
  const storage = {
    get: async (key: string) => blobs.get(key) ?? null,
  } as unknown as AudioStorage;

  const audio = new CountingAudio();
  const analysis = new AnalysisService(
    audio,
    new FakeAcousticEngine(),
    new FakeTextEngine(),
    new FakeAudioEngine(),
    usage,
  );
  const runner = new BatchRunService({
    analysis,
    batches,
    files: fileRepo,
    usage,
    storage,
    audioJobs: opts.jobs,
    chunk: 3,
  });
  const steps = new InMemorySteps();
  return { runner, steps, audio, saved, status, files, budgetChecks };
}

const audioVia = (input: SaveResultInput) =>
  (input.engines.audio as { meta?: Record<string, unknown> }).meta ?? {};

describe("BatchRunService with BATCH_ENGINE on", () => {
  it("submits one job for the whole batch and never calls the sync audio engine", async () => {
    const jobs = new ScriptedJobs();
    const w = world(7, { jobs });
    await w.runner.run(BATCH, w.steps);

    expect(jobs.submitted).toHaveLength(1);
    expect(jobs.submitted[0]!.map((c) => c.key)).toEqual(w.files.map((f) => f.id));
    expect(w.audio.calls).toHaveLength(0);
    expect([...w.status.values()]).toEqual(Array(7).fill("done"));
    for (const input of w.saved.values()) expect(audioVia(input).via).toBe("batch");
    expect(w.steps.names.filter((n) => n === "batch-audio:submit")).toHaveLength(1);
  });

  it("gives every clip the same verdict the sync engine gives", async () => {
    const batch = world(5, { jobs: new ScriptedJobs() });
    const sync = world(5);
    await batch.runner.run(BATCH, batch.steps);
    await sync.runner.run(BATCH, sync.steps);
    expect(batch.saved.size).toBe(5);
    for (const f of batch.files) {
      expect(batch.saved.get(f.id)?.resultJson).toBe(sync.saved.get(f.id)?.resultJson);
    }
  });

  it("falls back to the sync engine for exactly the clips the job failed", async () => {
    const jobs = new ScriptedJobs();
    jobs.failedKeys = new Set(["f_1", "f_4"]);
    const w = world(6, { jobs });
    await w.runner.run(BATCH, w.steps);

    expect(jobs.submitted).toHaveLength(1);
    expect(w.audio.calls).toHaveLength(2);
    expect([...w.status.values()]).toEqual(Array(6).fill("done"));
    expect(audioVia(w.saved.get("f_1")!).batchFallback).toMatch(/request error/);
    expect(audioVia(w.saved.get("f_4")!).batchFallback).toMatch(/request error/);
    expect(audioVia(w.saved.get("f_0")!).via).toBe("batch");
  });

  it("runs every clip on the sync engine when the job cannot be created", async () => {
    const jobs = new ScriptedJobs();
    jobs.failSubmit = true;
    const w = world(4, { jobs });
    await w.runner.run(BATCH, w.steps);

    expect(jobs.submitted).toHaveLength(1);
    expect(w.audio.calls).toHaveLength(4);
    expect([...w.status.values()]).toEqual(Array(4).fill("done"));
  });

  it("cancels a job that outlives the poll budget and runs the clips on sync", async () => {
    const jobs = new ScriptedJobs();
    jobs.neverFinish = true;
    const w = world(3, { jobs });
    await w.runner.run(BATCH, w.steps);

    expect(w.steps.sleeps).toHaveLength(BATCH_MAX_POLLS);
    expect(jobs.cancelled).toBe(1);
    expect(w.audio.calls).toHaveLength(3);
    expect([...w.status.values()]).toEqual(Array(3).fill("done"));
  });

  it("does not submit a job the budget cannot cover", async () => {
    const jobs = new ScriptedJobs();
    const w = world(4, { jobs, budgetOk: false });
    await w.runner.run(BATCH, w.steps);

    expect(jobs.submitted).toHaveLength(0);
    expect(w.budgetChecks[0]).toBe(4 * 60);
    expect(w.audio.calls).toHaveLength(4);
  });

  it("collects large batches in slices that keep each step result small", async () => {
    const jobs = new ScriptedJobs();
    const n = COLLECT_SLICE * 2 + 5;
    const w = world(n, { jobs });
    await w.runner.run(BATCH, w.steps);

    expect(jobs.submitted).toHaveLength(1);
    expect(w.steps.names.filter((s) => s.startsWith("batch-audio:collect:"))).toHaveLength(3);
    expect(w.audio.calls).toHaveLength(0);
    expect(w.saved.size).toBe(n);
  });
});

describe("BatchRunService with BATCH_ENGINE off", () => {
  it("runs every clip on the sync engine and submits nothing", async () => {
    const w = world(4);
    await w.runner.run(BATCH, w.steps);

    expect(w.audio.calls).toHaveLength(4);
    expect(w.steps.names.some((n) => n.startsWith("batch-audio"))).toBe(false);
    expect([...w.status.values()]).toEqual(Array(4).fill("done"));
  });
});
