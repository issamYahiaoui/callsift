// Deterministic fakes for every engine port. Same bytes in, same
// verdict and token counts out, after a fixed delay and at zero cost. They power CI, the end-to-end
// test, the benchmark (the fixed delay separates our overhead from the provider's)
// and the deployed demo, which must never spend tokens by default.
import {
  INTENSITIES,
  TONES,
  type AcousticSignals,
  type AnalysisEngine,
  type AudioVerdict,
  type EngineInput,
  type EngineOutcome,
  type TextVerdict,
  type TokenUsage,
} from "@callsift/core";

/** Phone-grade Opus is ~16 kbit/s, so ~2 kB per second of audio. */
const BYTES_PER_SEC = 2000;
const AUDIO_TOKENS_PER_SEC = 25;
/** Fixed output size of a fake JSON verdict, so dashboards have token counts to show. */
const VERDICT_OUTPUT_TOKENS = 120;
const TEXT_VERDICT_OUTPUT_TOKENS = 20;

/** Approximate tokens for a fake transcript: one per word. */
const wordTokens = (text: string) => (text ? text.split(" ").length : 0);

const sleep = (ms: number) =>
  ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();

/** FNV-1a over the clip: a stable, cheap fingerprint for picking a verdict. */
export function fingerprint(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const TRANSCRIPTS: Record<(typeof TONES)[number], string> = {
  neutral: "hello I am calling to check the status of my order number please",
  satisfied: "that fixed it thank you so much for your help have a great day",
  frustrated: "this is the third time I am calling and nothing has been done yet",
  upset: "this is unacceptable I want to speak to a manager right now",
  distressed: "please I really need help I do not know what to do anymore",
};

function toneOf(bytes: Uint8Array) {
  const h = fingerprint(bytes);
  return { h, tone: TONES[h % TONES.length]!, intensity: INTENSITIES[(h >>> 3) % 3]! };
}

async function timed<T>(
  delayMs: number,
  make: () => T,
  usage: TokenUsage,
  meta?: Record<string, unknown>,
): Promise<EngineOutcome<T>> {
  const started = Date.now();
  await sleep(delayMs);
  return { ok: true, data: make(), ms: Date.now() - started, costUsd: 0, usage, meta };
}

const audioTokens = (bytes: Uint8Array) =>
  Math.round(Math.max(1, bytes.length / BYTES_PER_SEC) * AUDIO_TOKENS_PER_SEC);

export class FakeAudioEngine implements AnalysisEngine<AudioVerdict> {
  constructor(private readonly delayMs = 0) {}

  async run({ bytes }: EngineInput): Promise<EngineOutcome<AudioVerdict>> {
    const { h, tone, intensity } = toneOf(bytes);
    const tokens = audioTokens(bytes);
    const meta = { audioTokens: tokens, fake: true };
    const usage = {
      inputTokens: tokens,
      outputTokens: VERDICT_OUTPUT_TOKENS,
      audioInputTokens: tokens,
    };
    return timed<AudioVerdict>(
      this.delayMs,
      () => ({
        emotional_tone: tone,
        emotional_intensity: intensity,
        background_noise_present: h % 4 === 0,
        background_noise_type: h % 4 === 0 ? "tv" : "",
        background_noise_severity: h % 4 === 0 ? "low" : "none",
        audio_quality: "clear",
        speaker_overlap_present: false,
        long_silence_present: false,
        confidence: 0.8,
        background_sounds_heard: h % 4 === 0 ? "television" : "none",
        customer_evidence: TRANSCRIPTS[tone].split(" ").slice(0, 8).join(" "),
        secondary_tone: "none",
        language: "en",
      }),
      usage,
      meta,
    );
  }
}

export class FakeAcousticEngine implements AnalysisEngine<AcousticSignals> {
  constructor(private readonly delayMs = 0) {}

  run({ bytes }: EngineInput): Promise<EngineOutcome<AcousticSignals>> {
    const { tone } = toneOf(bytes);
    const transcript = TRANSCRIPTS[tone];
    const tokens = audioTokens(bytes);
    const usage = {
      inputTokens: tokens,
      outputTokens: wordTokens(transcript),
      audioInputTokens: tokens,
    };
    return timed(
      this.delayMs,
      () => ({
        transcript,
        wordCount: transcript.split(" ").length,
        durationSec: Math.max(1, Math.round((bytes.length / BYTES_PER_SEC) * 10) / 10),
        language: "en",
        languageProb: 0.99,
        longestGapSec: 0.8,
        meanLogprob: -0.2,
        interruptionCount: 0,
      }),
      usage,
    );
  }
}

export class FakeTextEngine implements AnalysisEngine<TextVerdict> {
  constructor(private readonly delayMs = 0) {}

  run({ transcript = "" }: EngineInput): Promise<EngineOutcome<TextVerdict>> {
    const tone =
      (Object.entries(TRANSCRIPTS).find(([, t]) => t === transcript)?.[0] as
        TextVerdict["tone"] | undefined) ?? "neutral";
    const usage = { inputTokens: wordTokens(transcript), outputTokens: TEXT_VERDICT_OUTPUT_TOKENS };
    return timed(this.delayMs, () => ({ tone, intensity: "medium", confidence: 0.7 }), usage);
  }
}
