// Composition root: the ONE place adapters are chosen and wired to services.
// Swapping D1 for Postgres, R2 for S3, or Gemini for another vendor is an edit here
// and nowhere else — every other layer depends on the ports, not these classes.
import {
  GeminiAudioEngine,
  GeminiBatchAudioEngine,
  MODEL_PRIMARY,
  MODEL_TIEBREAK,
  TIEBREAK_TEMPERATURE,
} from "./adapters/gemini";
import { WhisperAcousticEngine } from "./adapters/whisper";
import { LlamaTextEngine } from "./adapters/textvote";
import { D1BatchRepository, D1FileRepository, D1UsageRepository } from "./adapters/d1";
import { ContainerSidecarEngine } from "./adapters/sidecar";
import { R2AudioStorage } from "./adapters/storage";
import type {
  AudioStorage,
  BatchRepository,
  FileRepository,
  UsageRepository,
} from "@callsift/core";
import { AnalysisService } from "./services/analysis.service";
import { BatchService } from "./services/batch.service";
import type { JobQueue, RateLimiter } from "@callsift/core";
import type { BatchId } from "@callsift/core";

export type Env = {
  DB: D1Database;
  AUDIO: R2Bucket;
  AI: Ai;
  BATCH_WF: Workflow;
  /** Durable Object namespace fronting the acoustic-sidecar container. */
  SIDECAR: DurableObjectNamespace;
  LOGIN_RL: RateLimit;
  API_RL: RateLimit;
  ANALYZE_RL: RateLimit;
  GEMINI_API_KEY: string;
  AUTH_USERNAME: string;
  AUTH_PASSWORD: string;
  SESSION_SECRET: string;
  PROCESSING_ENABLED: string;
  /** "true" routes Workflow clips through the Gemini Batch API (half token
   * rates, measured ~4 min queue latency per job). Off by default: sync is
   * under the cost ceiling on its own and keeps batch turnaround interactive. */
  BATCH_ENGINE?: string;
  /**
   * "true" runs the acoustic sidecar (DNSMOS / YAMNet / overlap) alongside the
   * two engines and lets its measurements reach fusion. OFF by default: with it
   * off the container is never started, fusion receives null, and every output
   * is byte-identical to the two-engine system. Its thresholds are provisional
   * (packages/core/src/calibration.json -> sidecar) and must be calibrated on
   * the probe set before this is switched on.
   */
  ACOUSTIC_SIDECAR?: string;
  /** Stage 2: arousal/valence. Requires a --build-arg WITH_SER=1 image. Report-only. */
  SIDECAR_SER?: string;
  DAILY_BUDGET_MIN: string;
  TOTAL_BUDGET_MIN: string;
};

/** Deploy-time constants. Changing them is a deploy, deliberately. */
export const LIMITS = {
  maxFilesPerBatch: 500,
  maxFileBytes: 100 * 1024 * 1024,
  maxConcurrentBatches: 3,
  workflowChunk: 3, // concurrent per-file steps: D1-write and Gemini-RPM friendly
  sessionMaxAgeS: 7 * 24 * 3600,
} as const;

/** Container cold start (1-3 s) + a 3-minute clip's inference, with headroom. */
const SIDECAR_TIMEOUT_MS = 45_000;

export type Container = {
  analysis: AnalysisService;
  batches: BatchService;
  batchEngineEnabled: boolean;
  // Ports, not implementations: nothing downstream can depend on D1 or R2.
  repos: {
    batches: BatchRepository;
    files: FileRepository;
    usage: UsageRepository;
  };
  storage: AudioStorage;
  limiters: { login: RateLimiter; api: RateLimiter; analyze: RateLimiter };
  auth: { username: string; password: string; secret: string };
};

/** Absent bindings must never degrade into a comparable value — fail closed. */
function requireSecret(
  env: Env,
  key: "AUTH_USERNAME" | "AUTH_PASSWORD" | "SESSION_SECRET" | "GEMINI_API_KEY",
): string {
  const value = env[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required secret: ${key}. Set it with: wrangler secret put ${key}`);
  }
  return value;
}

export function buildContainer(env: Env): Container {
  const auth = {
    username: requireSecret(env, "AUTH_USERNAME"),
    password: requireSecret(env, "AUTH_PASSWORD"),
    secret: requireSecret(env, "SESSION_SECRET"),
  };
  const geminiKey = requireSecret(env, "GEMINI_API_KEY");
  const caps = {
    dailyMin: Number(env.DAILY_BUDGET_MIN) || 500,
    totalMin: Number(env.TOTAL_BUDGET_MIN) || 2000,
  };

  const repos = {
    batches: new D1BatchRepository(env.DB),
    files: new D1FileRepository(env.DB),
    usage: new D1UsageRepository(env.DB, caps),
  };
  const storage = new R2AudioStorage(env.AUDIO);

  // Flag off (the default) => the engine is never constructed, the container is
  // never started, fusion receives null, and the pipeline is the one that shipped.
  const sidecar =
    env.ACOUSTIC_SIDECAR === "true" && env.SIDECAR
      ? new ContainerSidecarEngine(
          env.SIDECAR,
          LIMITS.workflowChunk,
          SIDECAR_TIMEOUT_MS,
          env.SIDECAR_SER === "true",
        )
      : undefined;

  const analysis = new AnalysisService(
    new GeminiAudioEngine(geminiKey, MODEL_PRIMARY),
    new WhisperAcousticEngine(env.AI),
    new LlamaTextEngine(env.AI),
    new GeminiAudioEngine(geminiKey, MODEL_TIEBREAK, TIEBREAK_TEMPERATURE),
    repos.usage,
    new GeminiBatchAudioEngine(geminiKey, MODEL_PRIMARY),
    new GeminiBatchAudioEngine(geminiKey, MODEL_TIEBREAK, TIEBREAK_TEMPERATURE),
    sidecar,
  );

  const queue: JobQueue = {
    async enqueueBatch(batchId: BatchId) {
      const instance = await env.BATCH_WF.create({ params: { batch_id: batchId } });
      return instance.id;
    },
  };

  const batches = new BatchService(
    repos.batches,
    repos.files,
    storage,
    repos.usage,
    queue,
    LIMITS,
    env.PROCESSING_ENABLED === "true",
  );

  return {
    analysis,
    batches,
    repos,
    storage,
    batchEngineEnabled: env.BATCH_ENGINE === "true",
    limiters: {
      login: toLimiter(env.LOGIN_RL),
      api: toLimiter(env.API_RL),
      analyze: toLimiter(env.ANALYZE_RL),
    },
    auth,
  };
}

const toLimiter = (rl: RateLimit): RateLimiter => ({
  allow: async (key: string) => (await rl.limit({ key })).success,
});
