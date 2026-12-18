// Composition root: the ONE place adapters are chosen and wired to services.
// Swapping D1 for Postgres, R2 for S3, or Gemini for another vendor is an edit here
// and nowhere else — every other layer depends on the ports, not these classes.
import { GeminiBatchAudioEngine, GeminiBatchJobs } from "./adapters/gemini-batch";
import {
  GeminiAudioEngine,
  type GeminiAuth,
  MODEL_PRIMARY,
  MODEL_TIEBREAK,
  TIEBREAK_TEMPERATURE,
} from "./adapters/gemini";
import { WhisperAcousticEngine, WHISPER_MODEL } from "./adapters/whisper";
import { LlamaTextEngine, LLAMA_MODEL } from "./adapters/textvote";
import { TracedBatchJobs, TracedEngine, type ModelCall } from "./adapters/traced-engine";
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
import { parseConfig, sidecarScope, type Config } from "./config";
import {
  FakeAcousticEngine,
  FakeAudioBatchJobs,
  FakeAudioEngine,
  FakeTextEngine,
} from "./adapters/fake";
import type { AnalysisEngine, AudioBatchJobs, JobQueue, RateLimiter } from "@callsift/core";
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
  /** "true" (the default) sends the audio of every clip in a dashboard batch to
   * the Gemini Batch API as ONE job: half the token rates, and the queue wait
   * (measured 2 to 4 minutes) is paid once per batch. "false" runs every clip
   * synchronously. Clips the job cannot answer fall back to sync either way. */
  BATCH_ENGINE?: string;
  /**
   * Runs the acoustic sidecar (DNSMOS / YAMNet / overlap) alongside the two
   * engines and lets its measurements reach fusion. "batch" (the deployed value)
   * runs it for dashboard batches only, "true" also for /api/analyze-one, and
   * "false" (the default) never: the container is never started, fusion receives
   * null, and every output is byte-identical to the two-engine system. Its
   * thresholds are fitted on the probe set by eval/calibrate_sidecar.py.
   */
  ACOUSTIC_SIDECAR?: string;
  /** Stage 2: arousal/valence. Requires a --build-arg WITH_SER=1 image. Report-only. */
  SIDECAR_SER?: string;
  DAILY_BUDGET_MIN: string;
  TOTAL_BUDGET_MIN: string;
  /** OTLP/HTTP collector base URL; unset = telemetry off (src/telemetry.ts). */
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_SERVICE_VERSION?: string;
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
  /** Interactive analysis (/api/analyze-one). */
  analysis: AnalysisService;
  /** Dashboard batches (the Workflow): the same engines, plus the sidecar when scoped in. */
  batchAnalysis: AnalysisService;
  batches: BatchService;
  /** Present when BATCH_ENGINE is on: one provider job per dashboard batch. */
  audioJobs?: AudioBatchJobs;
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
  // "batch" keeps it off the interactive path, where the container's memory is
  // billed for every second it is awake and short clips cost the most per minute.
  const scope = sidecarScope(config);
  const sidecar =
    scope.batch && env.SIDECAR
      ? new ContainerSidecarEngine(
          env.SIDECAR,
          LIMITS.workflowChunk,
          SIDECAR_TIMEOUT_MS,
          config.SIDECAR_SER,
        )
      : undefined;

  const fake = config.ENGINE_MODE === "fake";
  const build = (withSidecar: boolean) =>
    fake
      ? new AnalysisService(
          traced(new FakeAudioEngine(), "chat", FAKE_PROVIDER, "fake-audio"),
          traced(new FakeAcousticEngine(), "transcribe", FAKE_PROVIDER, "fake-transcribe"),
          traced(new FakeTextEngine(), "chat", FAKE_PROVIDER, "fake-text"),
          traced(new FakeAudioEngine(), "chat", FAKE_PROVIDER, "fake-audio-tiebreak"),
          repos.usage,
        )
      : liveAnalysis(env, config, repos.usage, withSidecar ? sidecar : undefined);
  const analysis = build(scope.interactive);
  const batchAnalysis = scope.interactive === scope.batch ? analysis : build(scope.batch);
  const audioJobs = !config.BATCH_ENGINE
    ? undefined
    : fake
      ? new TracedBatchJobs(new FakeAudioBatchJobs(), {
          operation: "chat",
          provider: FAKE_PROVIDER,
          model: "fake-audio",
        })
      : new TracedBatchJobs(new GeminiBatchJobs(geminiAuth(config), MODEL_PRIMARY), {
          operation: "chat",
          provider: GEMINI_PROVIDER,
          model: MODEL_PRIMARY,
          serverAddress: new URL(config.GEMINI_BASE_URL).host,
        });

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
    batchAnalysis,
    batches,
    repos,
    storage,
    audioJobs,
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
  const gemini = geminiAuth(config);
  // One GenAI span per model call (adapters/traced-engine.ts); a no-op without telemetry.
  const host = new URL(config.GEMINI_BASE_URL).host;
  const gem = <T>(engine: AnalysisEngine<T>, model: string, temperature?: number) =>
    new TracedEngine(engine, {
      operation: "chat",
      provider: GEMINI_PROVIDER,
      model,
      temperature,
      serverAddress: host,
    });
  return new AnalysisService(
    gem(new GeminiAudioEngine(gemini, MODEL_PRIMARY), MODEL_PRIMARY),
    traced(new WhisperAcousticEngine(env.AI), "transcribe", WORKERS_AI_PROVIDER, WHISPER_MODEL),
    traced(new LlamaTextEngine(env.AI), "chat", WORKERS_AI_PROVIDER, LLAMA_MODEL),
    gem(
      new GeminiAudioEngine(gemini, MODEL_TIEBREAK, TIEBREAK_TEMPERATURE),
      MODEL_TIEBREAK,
      TIEBREAK_TEMPERATURE,
    ),
    usage,
    gem(
      new GeminiBatchAudioEngine(gemini, MODEL_TIEBREAK, TIEBREAK_TEMPERATURE),
      MODEL_TIEBREAK,
      TIEBREAK_TEMPERATURE,
    ),
    sidecar,
  );
}

/** parseConfig guarantees the key in live mode. */
const geminiAuth = (config: Config): GeminiAuth => ({
  apiKey: config.GEMINI_API_KEY ?? "",
  baseUrl: config.GEMINI_BASE_URL,
});

// gen_ai.provider.name: the well-known value for the AI Studio endpoint, custom otherwise.
const GEMINI_PROVIDER = "gcp.gemini";
const WORKERS_AI_PROVIDER = "cloudflare.workers_ai";
const FAKE_PROVIDER = "callsift.fake";

function traced<T>(
  engine: AnalysisEngine<T>,
  operation: ModelCall["operation"],
  provider: string,
  model: string,
): AnalysisEngine<T> {
  return new TracedEngine(engine, { operation, provider, model });
}

const toLimiter = (rl: RateLimit): RateLimiter => ({
  allow: async (key: string) => (await rl.limit({ key })).success,
});
