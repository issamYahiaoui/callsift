// Ports: the contracts every layer depends on. No implementation, no platform types.
// Adapters implement these; services consume them; the composition root wires them.
import type { AnalysisResult, BatchId, FileId } from "./types";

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
export type SidecarSignals = {
  schema: number;
  decode: {
    durationSec: number;
    sampleRate: number;
    samples: number;
    sourceSampleRate: number;
    sourceChannels: number;
    sourceCodec: string;
    sourceFormat: string;
  };
  /** The clip was longer than the sidecar's analysis window and was cut. */
  truncated: boolean;
  /** ITU-T P.835 dimensions: speech quality, background intrusiveness, overall. */
  dnsmos: {
    sig: number;
    bak: number;
    ovrl: number;
    /** Worst window — intermittent damage a mean would bury. */
    bakMin: number;
    ovrlMin: number;
    windowsScored: number;
    windowsAvailable: number;
    windows: { tSec: number; sig: number; bak: number; ovrl: number }[];
  } | null;
  /** AudioSet tags over the whole clip and over the quietest frames (where noise lives). */
  yamnet: {
    frames: number;
    quietFrames: number;
    top: SidecarClassScore[];
    quiet: SidecarClassScore[];
    note?: string;
  } | null;
  /** Share of frames pyannote's powerset head puts at >= 2 simultaneous speakers. */
  overlap: {
    fraction: number;
    seconds: number;
    speechFraction: number;
    frames: number;
    frameSec: number;
    chunks: number;
  } | null;
  /** Stage 2, report-only: dimensional affect. NEVER a fusion input. */
  ser: { arousal: number; valence: number; dominance: number; cpuMs: number } | null;
  cpuMs: number;
  wallMs: number;
  stageCpuMs?: Record<string, number>;
  dnsmosError?: string;
  yamnetError?: string;
  overlapError?: string;
  serError?: string;
};

export type SidecarClassScore = { label: string; score: number };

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

export type EngineOutcome<T> =
  | { ok: true; data: T; ms: number; costUsd: number; meta?: Record<string, unknown> }
  | { ok: false; error: string; ms: number; costUsd: number };
