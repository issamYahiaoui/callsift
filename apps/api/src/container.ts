// Composition root: the ONE place adapters are chosen and wired to services.
// Swapping D1 for Postgres, R2 for S3, or Gemini for another vendor is an edit here
// and nowhere else — every other layer depends on the ports, not these classes.
import {
  GeminiAudioEngine,
  GeminiBatchAudioEngine,
  type GeminiAuth,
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
import { parseConfig, type Config } from "./config";
import { FakeAcousticEngine, FakeAudioEngine, FakeTextEngine } from "./adapters/fake";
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
  GEMINI_API_KEY?: string;
  GEMINI_BASE_URL?: string;
  /** "fake" swaps every engine for its deterministic fake: no provider calls, no spend. */
  ENGINE_MODE?: string;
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

export function buildContainer(env: Env): Container {
  const config = parseConfig(env);
  const auth = {
    username: config.AUTH_USERNAME,
    password: config.AUTH_PASSWORD,
    secret: config.SESSION_SECRET,
  };
  const caps = { dailyMin: config.DAILY_BUDGET_MIN, totalMin: config.TOTAL_BUDGET_MIN };

  const repos = {
    batches: new D1BatchRepository(env.DB),
    files: new D1FileRepository(env.DB),
    usage: new D1UsageRepository(env.DB, caps),
  };
  const storage = new R2AudioStorage(env.AUDIO);

  // Flag off (the default) => the engine is never constructed, the container is
  // never started, fusion receives null, and the pipeline is the one that shipped.
  const sidecar =
    config.ACOUSTIC_SIDECAR && env.SIDECAR
      ? new ContainerSidecarEngine(
          env.SIDECAR,
          LIMITS.workflowChunk,
          SIDECAR_TIMEOUT_MS,
          config.SIDECAR_SER,
        )
      : undefined;

  const analysis =
    config.ENGINE_MODE === "fake"
      ? new AnalysisService(
          new FakeAudioEngine(),
          new FakeAcousticEngine(),
          new FakeTextEngine(),
          new FakeAudioEngine(),
          repos.usage,
        )
      : liveAnalysis(env, config, repos.usage, sidecar);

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
    config.PROCESSING_ENABLED,
  );

  return {
    analysis,
    batches,
    repos,
    storage,
    batchEngineEnabled: config.BATCH_ENGINE,
    limiters: {
      login: toLimiter(env.LOGIN_RL),
      api: toLimiter(env.API_RL),
      analyze: toLimiter(env.ANALYZE_RL),
    },
    auth,
  };
}

function liveAnalysis(
  env: Env,
  config: Config,
  usage: UsageRepository,
  sidecar: ContainerSidecarEngine | undefined,
): AnalysisService {
  // parseConfig guarantees the key in live mode.
  const gemini: GeminiAuth = {
    apiKey: config.GEMINI_API_KEY ?? "",
    baseUrl: config.GEMINI_BASE_URL,
  };
  return new AnalysisService(
    new GeminiAudioEngine(gemini, MODEL_PRIMARY),
    new WhisperAcousticEngine(env.AI),
    new LlamaTextEngine(env.AI),
    new GeminiAudioEngine(gemini, MODEL_TIEBREAK, TIEBREAK_TEMPERATURE),
    usage,
    new GeminiBatchAudioEngine(gemini, MODEL_PRIMARY),
    new GeminiBatchAudioEngine(gemini, MODEL_TIEBREAK, TIEBREAK_TEMPERATURE),
    sidecar,
  );
}

const toLimiter = (rl: RateLimit): RateLimiter => ({
  allow: async (key: string) => (await rl.limit({ key })).success,
});
