// Ports: the contracts every layer depends on. No implementation, no platform types.
// Adapters implement these; services consume them; the composition root wires them.
import type { AnalysisResult, AudioVerdict, BatchId, FileId } from "./types";
import type { SidecarSignals } from "./sidecar";

export interface BatchRepository {
  create(input: { manifestName: string | null; files: NewFile[] }): Promise<BatchId>;
  find(id: BatchId): Promise<BatchRecord | null>;
  list(limit?: number): Promise<BatchSummary[]>;
  claimForProcessing(id: BatchId): Promise<boolean>; // atomic created -> processing
  attachWorkflow(id: BatchId, workflowId: string): Promise<void>;
  countRunning(): Promise<number>;
  finalize(id: BatchId): Promise<BatchStatus>;
  remove(id: BatchId): Promise<string[]>; // returns storage keys to purge
  countTiebreaks(id: BatchId): Promise<number>;
}

export interface FileRepository {
  listUploaded(batchId: BatchId): Promise<PlannedFile[]>;
  listWithResults(batchId: BatchId): Promise<FileWithResult[]>;
  findPlanned(batchId: BatchId, name: string): Promise<PlannedFile | null>;
  markUploaded(id: FileId, sizeBytes: number): Promise<void>;
  markProcessing(id: FileId): Promise<number>; // returns attempt count
  markDone(id: FileId, durationSec: number): Promise<void>;
  markError(id: FileId, stage: string, message: string): Promise<void>;
  markSkipped(id: FileId, reason: string): Promise<void>;
  failPendingUploads(batchId: BatchId): Promise<void>;
  saveResult(input: SaveResultInput): Promise<void>;
  /** Engine internals for one file — powers the dashboard's row expander. */
  findDiagnostics(batchId: BatchId, name: string): Promise<FileDiagnostics | null>;
}

export type FileDiagnostics = {
  engines: Record<string, unknown>;
  notes: string[];
  agreement: number | null;
  tiebreakUsed: boolean;
  timings: Timings;
  costUsd: number | null;
};

export interface UsageRepository {
  check(estimatedSec: number): Promise<BudgetVerdict>;
  record(audioSec: number, costUsd: number): Promise<void>;
  today(): Promise<UsageToday>;
}

export interface AudioStorage {
  put(key: string, body: ReadableStream | null): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(keys: string[]): Promise<void>;
}

/** One classification engine. Implementations must never throw — they return failure. */
export interface AnalysisEngine<T> {
  run(input: EngineInput): Promise<EngineOutcome<T>>;
}

/**
 * A provider batch job that carries the audio requests of a whole dashboard
 * batch, so the provider's queue wait is paid once per batch, not once per clip.
 * Like an engine, no method throws: failures come back as values, and the
 * caller falls back to the synchronous engine for any clip without a verdict.
 */
export interface AudioBatchJobs {
  /** Make one clip available to the provider; returns a small reference to it. */
  stage(input: { bytes: Uint8Array; mimeType: string }): Promise<Staged<string>>;
  /** One job for every staged clip; `key` comes back with that clip's verdict. */
  submit(clips: StagedClip[]): Promise<Staged<string>>;
  status(job: string): Promise<BatchJobStatus>;
  /** Verdicts of a finished job for the given keys; a missing key is a failed outcome. */
  results(job: string, keys: string[]): Promise<Record<string, EngineOutcome<AudioVerdict>>>;
  /** Best effort: stop a job nobody will collect, so it cannot bill later. */
  cancel(job: string): Promise<void>;
}

export type Staged<T> = { ok: true; value: T } | { ok: false; error: string };
export type StagedClip = { key: string; ref: string; mimeType: string };
export type BatchJobStatus =
  { state: "running" } | { state: "succeeded" } | { state: "failed"; error: string };

export interface JobQueue {
  enqueueBatch(batchId: BatchId): Promise<string>; // returns job/workflow id
}

// ---------- acoustic sidecar ----------
/**
 * What the acoustic sidecar measures. Every field is a MEASUREMENT, not a
 * judgement: DNSMOS P.835 scores, AudioSet class scores and a powerset overlap
 * count, produced by three ONNX models in a Cloudflare Container (see
 * apps/api/sidecar/). The audio stays inside the Cloudflare account.
 *
 * Any of the three blocks may be null — a model that fails to load must degrade
 * that one signal, never the clip. The engine as a whole is optional: it is
 * gated behind the ACOUSTIC_SIDECAR flag and fusion treats its absence as "no
 * evidence", never as evidence of absence.
 */
export type { SidecarClassScore, SidecarSignals } from "./sidecar";

/** The sidecar is an engine like any other — same port, same failure contract. */
export type SidecarEngine = AnalysisEngine<SidecarSignals>;

export interface RateLimiter {
  allow(key: string): Promise<boolean>;
}

// ---------- shared shapes ----------
export type BatchStatus = "created" | "processing" | "done" | "done_with_errors" | "failed";
export type FileStatus = "pending" | "uploaded" | "processing" | "done" | "error" | "skipped";

export type NewFile = { name: string; sizeBytes: number; expectedJson: string | null };
export type PlannedFile = { id: FileId; name: string; storageKey: string };

export type BatchRecord = {
  id: BatchId;
  createdAt: string;
  status: BatchStatus;
  manifestName: string | null;
  totalFiles: number;
  doneFiles: number;
  errorFiles: number;
  startedAt: string | null;
  finishedAt: string | null;
  totalCostUsd: number | null;
  totalAudioSec: number | null;
};

export type BatchSummary = Pick<
  BatchRecord,
  "id" | "createdAt" | "status" | "manifestName" | "totalFiles" | "doneFiles" | "errorFiles"
>;

export type FileWithResult = {
  name: string;
  status: FileStatus;
  errorStage: string | null;
  errorMessage: string | null;
  durationSec: number | null;
  position: number;
  result: AnalysisResult | null;
  expected: Record<string, unknown> | null;
  totalMs: number | null;
  costUsd: number | null;
  tiebreakUsed: boolean;
  /** What fusion overrode or doubted for this file; empty when the engines agreed. */
  notes: string[];
};

export type SaveResultInput = {
  fileId: FileId;
  batchId: BatchId;
  result: AnalysisResult;
  resultJson: string;
  engines: Record<string, unknown>;
  agreement: number | null;
  tiebreakUsed: boolean;
  language: string | null;
  timings: Timings;
  costUsd: number;
  /** Fusion decisions (overrides, degraded paths) — without these a fabricated
   *  acoustic result is indistinguishable from a measured one. */
  notes: string[];
};

export type Timings = {
  whisperMs: number | null;
  geminiAudioMs: number | null;
  textVoteMs: number | null;
  tiebreakMs: number | null;
  totalMs: number;
};

export type BudgetVerdict = { allowed: boolean; reason?: string };
export type UsageToday = { audioMin: number; costUsd: number; dailyCapMin: number };

export type EngineInput = {
  bytes: Uint8Array;
  mimeType: string;
  transcript?: string;
  language?: string; // text engines
  disagreement?: { a: string; b: string }; // tiebreak context
  excludeNotes?: string[]; // eval: drop prompt worked examples by key
};

/** Token counts as the provider reports them; absent when it reports none. */
export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  /** Included in inputTokens. */
  audioInputTokens?: number;
  /** Included in outputTokens (billed at the output rate). */
  reasoningOutputTokens?: number;
};

export type EngineOutcome<T> =
  | {
      ok: true;
      data: T;
      ms: number;
      costUsd: number;
      usage?: TokenUsage;
      meta?: Record<string, unknown>;
    }
  | { ok: false; error: string; ms: number; costUsd: number };
