// ASR adapter: whisper-large-v3-turbo + deterministic acoustic signal extraction.
// Implements AnalysisEngine<AcousticSignals> — the fusion layer trusts these
// measurements over LLM judgement for silence and quality.
import { toBase64 } from "@callsift/core";
import type { AnalysisEngine, EngineInput, EngineOutcome } from "@callsift/core";
import type { AcousticSignals } from "@callsift/core";

export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
const COST_PER_MIN = 0.00051; // developers.cloudflare.com/workers-ai/platform/pricing
const INTERRUPTION_SEC = 0.15; // segment starting this soon after the last = talk-over

type Segment = {
  start: number;
  end: number;
  text: string;
  avg_logprob: number;
  no_speech_prob: number;
  compression_ratio: number;
};

type WhisperResponse = {
  text?: string;
  segments?: Segment[];
  transcription_info?: { language?: string; language_probability?: number; duration?: number };
};

export class WhisperAcousticEngine implements AnalysisEngine<AcousticSignals> {
  readonly name = "whisper-acoustic";

  constructor(private readonly ai: Ai) {}

  async run({ bytes }: EngineInput): Promise<EngineOutcome<AcousticSignals>> {
    const started = Date.now();
    try {
      // vad_filter is a first-party parameter — Whisper hallucinates on silence without it.
      const out = (await this.ai.run(WHISPER_MODEL, {
        audio: toBase64(bytes),
        vad_filter: true,
      })) as WhisperResponse;
      const data = extractSignals(out);
      return {
        ok: true,
        data,
        ms: Date.now() - started,
        costUsd: (data.durationSec / 60) * COST_PER_MIN,
      };
    } catch (e) {
      return {
        ok: false,
        error: `whisper: ${String(e).slice(0, 200)}`,
        ms: Date.now() - started,
        costUsd: 0,
      };
    }
  }
}

export function extractSignals(out: WhisperResponse): AcousticSignals {
  const segments = (out.segments ?? []).filter((s) => (s.text ?? "").trim().length > 0);
  const info = out.transcription_info ?? {};
  const durationSec = info.duration ?? (segments.length ? segments[segments.length - 1].end : 0);
  const transcript = (out.text ?? "").trim();

  const { longestGapSec, interruptionCount } = analyzeTiming(segments, durationSec);
  const wordCount = transcript.split(/\s+/).filter(Boolean).length;

  return {
    transcript,
    wordCount,
    durationSec,
    language: info.language ?? "",
    languageProb: info.language_probability ?? 0,
    longestGapSec,
    interruptionCount,
    meanLogprob: mean(
      segments.map((s) => s.avg_logprob),
      -10,
    ),
  };
}

/** Speech regions come from VAD, so the space between them is genuine dead air. */
function analyzeTiming(segments: Segment[], durationSec: number) {
  let longestGapSec = 0;
  let interruptionCount = 0;
  let cursor = 0;

  segments.forEach((s, i) => {
    longestGapSec = Math.max(longestGapSec, s.start - cursor);
    cursor = Math.max(cursor, s.end);
    if (i > 0 && s.start - segments[i - 1].end < INTERRUPTION_SEC) interruptionCount++;
  });
  longestGapSec = Math.max(longestGapSec, durationSec - cursor); // trailing silence counts

  return { longestGapSec: Math.round(longestGapSec * 100) / 100, interruptionCount };
}

const mean = (xs: number[], fallback: number) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : fallback;
