// Gemini Batch API: the same prompt, schema and model as the sync path, at half
// the token rates, with no turnaround guarantee. Two shapes live here:
//   GeminiBatchJobs        one job for a whole dashboard batch (the Workflow's audio pass)
//   GeminiBatchAudioEngine one single-request job per call (the batch-mode tiebreak)
import {
  filesApiUpload,
  MODEL_PRIMARY,
  parseResponse,
  requestWithAudio,
  buildRequest,
  type ClassifyOpts,
  type GeminiAuth,
  type GenerateContentResponse,
} from "./gemini";
import type {
  AnalysisEngine,
  AudioBatchJobs,
  AudioVerdict,
  BatchJobStatus,
  EngineInput,
  EngineOutcome,
  Staged,
  StagedClip,
} from "@callsift/core";

/** Give up polling a single-request job after this long and let the caller fall back to sync.
 * Measured 2026-09-01: even a trivial one-request job takes ~4 min to clear
 * the queue, so the budget must sit above that or every clip falls back. */
const BATCH_POLL_BUDGET_MS = 330_000;
const BATCH_POLL_INTERVAL_MS = 5_000;
// Observed live states use BATCH_STATE_*; the docs describe JOB_STATE_*. Match both.
const TERMINAL_FAILURE = /(JOB|BATCH)_STATE_(FAILED|CANCELLED|EXPIRED)/;

type InlinedResponse = {
  response?: GenerateContentResponse;
  error?: { message?: string };
  metadata?: { key?: string };
};

type Operation = {
  name?: string;
  done?: boolean;
  error?: { message?: string };
  metadata?: { state?: string };
  response?: {
    inlinedResponses?: { inlinedResponses?: InlinedResponse[] } | InlinedResponse[];
  };
};

const failure = (error: string, t0: number): EngineOutcome<AudioVerdict> => ({
  ok: false,
  error: error.slice(0, 300),
  ms: Date.now() - t0,
  costUsd: 0,
});

async function createJob(
  auth: GeminiAuth,
  model: string,
  requests: { request: unknown; metadata: { key: string } }[],
): Promise<Staged<string>> {
  const res = await fetch(`${auth.baseUrl}/v1beta/models/${model}:batchGenerateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": auth.apiKey },
    body: JSON.stringify({
      batch: { display_name: "callsift", input_config: { requests: { requests } } },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = (await res.text()).slice(0, 300);
    return { ok: false, error: `gemini batch create ${res.status}: ${errText}` };
  }
  const op = (await res.json()) as Operation;
  return op.name
    ? { ok: true, value: op.name }
    : { ok: false, error: "gemini batch create: no operation name" };
}

/** null when the poll itself failed: a transient blip, not a job state. */
async function getJob(auth: GeminiAuth, job: string): Promise<Operation | null> {
  const res = await fetch(`${auth.baseUrl}/v1beta/${job}`, {
    headers: { "x-goog-api-key": auth.apiKey },
    signal: AbortSignal.timeout(30_000),
  });
  return res.ok ? ((await res.json()) as Operation) : null;
}

function jobStatus(op: Operation): BatchJobStatus {
  const state = op.metadata?.state ?? "";
  if (TERMINAL_FAILURE.test(state)) return { state: "failed", error: `gemini batch ${state}` };
  if (!op.done) return { state: "running" };
  if (op.error) {
    return {
      state: "failed",
      error: `gemini batch failed: ${op.error.message ?? "unknown"}`.slice(0, 300),
    };
  }
  return { state: "succeeded" };
}

function inlinedResponses(op: Operation): InlinedResponse[] {
  const raw = op.response?.inlinedResponses;
  return (Array.isArray(raw) ? raw : raw?.inlinedResponses) ?? [];
}

function outcomeOf(
  item: InlinedResponse | undefined,
  model: string,
  t0: number,
): EngineOutcome<AudioVerdict> {
  if (!item) return failure("gemini batch done but no inlined response", t0);
  if (item.error) {
    return failure(`gemini batch request error: ${item.error.message ?? "unknown"}`, t0);
  }
  try {
    return parseResponse(item.response ?? {}, model, t0, "batch");
  } catch (e) {
    return failure(`gemini batch parse: ${String(e)}`, t0);
  }
}

async function cancelJob(auth: GeminiAuth, job: string): Promise<void> {
  await fetch(`${auth.baseUrl}/v1beta/${job}:cancel`, {
    method: "POST",
    headers: { "x-goog-api-key": auth.apiKey },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    /* the job expires on its own; nobody collects it */
  });
}

/**
 * One job per dashboard batch. Each clip is uploaded through the Files API first,
 * so the job body carries file references rather than base64 audio and stays far
 * under the inline-request size cap whatever the batch size. The queue wait is
 * then paid once per batch instead of once per clip.
 */
export class GeminiBatchJobs implements AudioBatchJobs {
  constructor(
    private readonly auth: GeminiAuth,
    private readonly model: string = MODEL_PRIMARY,
  ) {}

  async stage(input: { bytes: Uint8Array; mimeType: string }): Promise<Staged<string>> {
    try {
      return { ok: true, value: await filesApiUpload(this.auth, input.bytes, input.mimeType) };
    } catch (e) {
      return { ok: false, error: `gemini stage: ${String(e)}`.slice(0, 300) };
    }
  }

  async submit(clips: StagedClip[]): Promise<Staged<string>> {
    if (clips.length === 0) return { ok: false, error: "gemini batch: no clips to submit" };
    try {
      const requests = clips.map((c) => ({
        request: requestWithAudio({ fileData: { fileUri: c.ref, mimeType: c.mimeType } }, {}),
        metadata: { key: c.key },
      }));
      return await createJob(this.auth, this.model, requests);
    } catch (e) {
      return { ok: false, error: `gemini batch exception: ${String(e)}`.slice(0, 300) };
    }
  }

  async status(job: string): Promise<BatchJobStatus> {
    try {
      const op = await getJob(this.auth, job);
      return op ? jobStatus(op) : { state: "running" };
    } catch {
      return { state: "running" }; // a poll blip costs one interval, never the batch
    }
  }

  async results(job: string, keys: string[]): Promise<Record<string, EngineOutcome<AudioVerdict>>> {
    const t0 = Date.now();
    let items: InlinedResponse[] = [];
    let error = "gemini batch results unavailable";
    try {
      const op = await getJob(this.auth, job);
      if (op) items = inlinedResponses(op);
    } catch (e) {
      error = `gemini batch results: ${String(e)}`;
    }
    const byKey = new Map(items.map((item) => [item.metadata?.key, item]));
    return Object.fromEntries(
      keys.map((key) => {
        const item = byKey.get(key);
        return [key, item ? outcomeOf(item, this.model, t0) : failure(error, t0)];
      }),
    );
  }

  cancel(job: string): Promise<void> {
    return cancelJob(this.auth, job);
  }
}

/**
 * One clip through the Batch API: a single-request inline job, polled to
 * completion. The discount applies per API, not per job size, so a one-request
 * job still bills at half rate; the price is turnaround, which the durable
 * Workflow absorbs and a sync fallback caps.
 */
async function classifyAudioBatch(
  auth: GeminiAuth,
  bytes: Uint8Array,
  mime: string,
  opts: ClassifyOpts & { model: string },
): Promise<EngineOutcome<AudioVerdict>> {
  const t0 = Date.now();
  try {
    const request = await buildRequest(auth, bytes, mime, opts);
    const created = await createJob(auth, opts.model, [{ request, metadata: { key: "0" } }]);
    if (!created.ok) return failure(created.error, t0);

    while (Date.now() - t0 < BATCH_POLL_BUDGET_MS) {
      await new Promise((r) => setTimeout(r, BATCH_POLL_INTERVAL_MS));
      const op = await getJob(auth, created.value);
      if (!op) continue; // transient poll blips just cost one interval
      const status = jobStatus(op);
      if (status.state === "failed") return failure(status.error, t0);
      if (status.state === "succeeded") return outcomeOf(inlinedResponses(op)[0], opts.model, t0);
    }
    await cancelJob(auth, created.value); // so an abandoned job cannot bill later
    return failure(`gemini batch timeout after ${Math.round(BATCH_POLL_BUDGET_MS / 1000)}s`, t0);
  } catch (e) {
    return failure(`gemini batch exception: ${String(e).slice(0, 200)}`, t0);
  }
}

/** Same prompt, schema and model as the sync engine: half the token rates, slow turnaround. */
export class GeminiBatchAudioEngine implements AnalysisEngine<AudioVerdict> {
  constructor(
    private readonly auth: GeminiAuth,
    private readonly model: string = MODEL_PRIMARY,
    private readonly temperature?: number,
  ) {}

  run(input: EngineInput): Promise<EngineOutcome<AudioVerdict>> {
    return classifyAudioBatch(this.auth, input.bytes, input.mimeType, {
      model: this.model,
      temperature: this.temperature,
      excludeNotes: input.excludeNotes,
      tiebreakContext: input.disagreement,
    });
  }
}
