// Analyzes ONE clip: runs the engines, fuses their verdicts, records usage.
// Depends only on ports — no Cloudflare, no HTTP, no SQL.
import { inspectOggOpus, sniffAudioContainer } from "@callsift/core";
import {
  fuse,
  isTransient,
  MIN_TRANSCRIPT_WORDS,
  repair,
  toCanonicalJson,
  validate,
} from "@callsift/core";

import type {
  AnalysisEngine,
  EngineOutcome,
  SidecarSignals,
  Timings,
  UsageRepository,
} from "@callsift/core";
import type { AcousticSignals, AnalysisResult, AudioVerdict, TextVerdict } from "@callsift/core";

export type ClipAnalysis = {
  ok: boolean;
  error?: string;
  errorStage?: string;
  result?: AnalysisResult;
  resultJson?: string;
  agreement?: number;
  tiebreakUsed: boolean;
  wantTiebreak: boolean;
  audioEngineTransient: boolean;
  language?: string;
  durationSec: number;
  engines: Record<string, unknown>;
  timings: Timings;
  costUsd: number;
  notes: string[];
};

export type AnalysisOptions = {
  allowTiebreak?: boolean;
  excludeNotes?: string[];
  baseline?: boolean;
  /**
   * This clip's audio verdict from the Batch API job the Workflow submitted for
   * the whole dashboard batch (half the token rates). When present the audio
   * engine is not called again, unless the batch verdict failed: then the clip
   * falls back to the sync engine. Absent (the default) is the interactive path
   * of the single-clip analyze and the eval harness: same prompt, same model,
   * same outputs; only the billing rate and turnaround differ.
   */
  batchAudio?: EngineOutcome<AudioVerdict>;
};

/** ASR blows past the isolate memory budget long before the upload cap. */
const ACOUSTIC_MAX_BYTES = 20 * 1024 * 1024;
/** Per-clip fixed overhead makes a second audio pass breach $/min on short clips. */
const TIEBREAK_MIN_DURATION_SEC = 45;
const AUDIO_TOKENS_PER_SEC = 25;

export class AnalysisService {
  constructor(
    private readonly audio: AnalysisEngine<AudioVerdict>,
    private readonly acoustic: AnalysisEngine<AcousticSignals>,
    private readonly text: AnalysisEngine<TextVerdict>,
    private readonly tiebreak: AnalysisEngine<AudioVerdict>,
    private readonly usage: UsageRepository,
    /** Batch-API twin of the tiebreak; absent in tests that don't exercise it. */
    private readonly tiebreakBatch?: AnalysisEngine<AudioVerdict>,
    /**
     * Acoustic sidecar (DNSMOS / YAMNet / overlap). Undefined unless the
     * ACOUSTIC_SIDECAR flag is on — and while it is undefined nothing about this
     * service's behaviour changes: no container call, no extra cost, no extra
     * engine row, and fusion sees no `sidecar` key at all.
     */
    private readonly sidecar?: AnalysisEngine<SidecarSignals>,
  ) {}

  async analyze(
    bytes: Uint8Array,
    name: string,
    opts: AnalysisOptions = {},
  ): Promise<ClipAnalysis> {
    const started = Date.now();
    const sniff = sniffAudioContainer(bytes);
    if (!sniff.ok) return this.rejected(sniff.reason, "validate", started);

    const mimeType = mimeFor(name);
    const input = { bytes, mimeType, excludeNotes: opts.excludeNotes };
    // Decode-free codec evidence (bitrate, bandwidth mix) — pure bytes, $0, and the
    // only signal either engine cannot see. null for non-Opus containers.
    const container = sniff.container === "ogg" ? inspectOggOpus(bytes) : null;

    // Baseline mode: ONE audio call, no ASR, no vote, no fusion overrides. This is
    // the comparison the ensemble must beat to justify its existence (docs/design.md).
    if (opts.baseline) return this.baseline(input, started);

    // The audio engine deliberately does NOT see the transcript: feeding it ASR
    // output pulled its prosody judgement toward the words (measured: the grounded
    // engine lost the warm-delivery "satisfied" that the same model hears when
    // listening alone), correlates the two engines the fusion treats as
    // independent, and spends prompt tokens against the ceiling. Words reach the
    // verdict through the text vote, where fusion can weigh them explicitly.
    const viaBatch = opts.batchAudio !== undefined;
    // The sidecar joins the same fan-out: it is pure measurement, depends on
    // nothing the other engines produce, and its wall time hides behind theirs.
    let [acoustic, audio, sidecar] = await Promise.all([
      bytes.length <= ACOUSTIC_MAX_BYTES
        ? this.acoustic.run(input)
        : Promise.resolve(
            failed<AcousticSignals>("skipped: file too large for ASR (audio-only path)"),
          ),
      opts.batchAudio ? Promise.resolve(opts.batchAudio) : this.audio.run(input),
      this.sidecar ? this.sidecar.run(input) : Promise.resolve(undefined),
    ]);
    const signals = acoustic.ok ? acoustic.data : null;

    // Batch turnaround has no SLA and its availability is a billing precondition;
    // ANY batch failure falls back to the full sync ensemble. Sync is itself under
    // the ceiling ($0.0026/min worst case at current measured tokens) — batch is
    // the margin-widener, never a correctness dependency. The original batch error
    // is kept in the engine meta so the diagnostics show which rate was billed.
    let batchFellBack = false;
    if (viaBatch && !audio.ok) {
      const batchError = audio.error;
      audio = await this.audio.run(input);
      batchFellBack = true;
      if (audio.ok) audio = { ...audio, meta: { ...audio.meta, batchFallback: batchError } };
    }

    // When the ASR engine itself failed there IS no transcript, and saying "too
    // short" blames the file for an infrastructure problem — the message the
    // dashboard and the fusion note both surface. Name the real cause.
    const text =
      signals && signals.wordCount >= MIN_TRANSCRIPT_WORDS
        ? await this.text.run({
            ...input,
            transcript: signals.transcript,
            language: signals.language,
          })
        : failed<TextVerdict>(
            acoustic.ok
              ? "skipped: transcript too short"
              : `skipped: no transcript (${acoustic.error})`,
          );

    let fusion = fuse({ audio, acoustic, text, container, sidecar });
    let tiebreak: EngineOutcome<AudioVerdict> | undefined;
    const durationSec =
      signals?.durationSec ||
      (audio.ok ? ((audio.meta?.audioTokens as number) ?? 0) / AUDIO_TOKENS_PER_SEC : 0);

    if (
      fusion.ok &&
      fusion.wantTiebreak &&
      opts.allowTiebreak !== false &&
      durationSec >= TIEBREAK_MIN_DURATION_SEC
    ) {
      // In batch mode the tiebreak rides the Batch API too: it is not
      // latency-critical inside the Workflow, and half-rate is what keeps even a
      // tiebroken 45s clip under the ceiling per-clip.
      const tiebreakEngine =
        viaBatch && !batchFellBack && this.tiebreakBatch ? this.tiebreakBatch : this.tiebreak;
      tiebreak = await tiebreakEngine.run({
        ...input,
        disagreement: {
          a: audio.ok ? audio.data.emotional_tone : "unknown",
          b: text.ok ? text.data.tone : "unknown",
        },
      });
      fusion = fuse({ audio, acoustic, text, tiebreak, container, sidecar });
    }

    const costUsd = [audio, acoustic, text, tiebreak, sidecar].reduce(
      (sum, e) => sum + (e?.costUsd ?? 0),
      0,
    );
    const timings: Timings = {
      whisperMs: acoustic.ms,
      geminiAudioMs: audio.ms,
      textVoteMs: text.ms,
      tiebreakMs: tiebreak?.ms ?? 0,
      totalMs: Date.now() - started,
    };
    // Spend happened even when analysis failed — always account for it.
    if (durationSec > 0 || costUsd > 0) {
      await this.usage.record(durationSec, costUsd).catch(() => {
        /* accounting must not fail a clip */
      });
    }

    const engines = {
      audio,
      tiebreak,
      acoustic: acoustic.ok ? { ...acoustic, data: preview(acoustic.data) } : acoustic,
      text,
      container,
      // Absent (not null) when the flag is off, so a stored diagnostics payload
      // from a flag-off run is byte-identical to one from before the sidecar.
      // The payload is already bounded: the sidecar caps itself at 8 DNSMOS
      // windows and 5 AudioSet classes per reading (~2 KB).
      ...(sidecar ? { sidecar } : {}),
    };
    const audioEngineTransient = !audio.ok && isTransient(audio.error);

    if (!fusion.ok) {
      return {
        ok: false,
        error: fusion.error,
        errorStage: audio.ok ? "fusion" : "audio_engine",
        tiebreakUsed: false,
        wantTiebreak: false,
        audioEngineTransient,
        durationSec,
        engines,
        timings,
        costUsd,
        notes: [],
      };
    }
    return {
      ok: true,
      result: fusion.result,
      resultJson: fusion.resultJson,
      agreement: fusion.agreement,
      tiebreakUsed: fusion.tiebreakUsed,
      wantTiebreak: fusion.wantTiebreak,
      audioEngineTransient,
      language: signals?.language || (audio.ok ? audio.data.language : undefined),
      durationSec,
      engines,
      timings,
      costUsd,
      notes: fusion.notes,
    };
  }

  private async baseline(
    input: { bytes: Uint8Array; mimeType: string; excludeNotes?: string[] },
    started: number,
  ): Promise<ClipAnalysis> {
    const audio = await this.audio.run(input);
    const timings: Timings = {
      whisperMs: null,
      geminiAudioMs: audio.ms,
      textVoteMs: null,
      tiebreakMs: null,
      totalMs: Date.now() - started,
    };
    const durationSec = audio.ok
      ? ((audio.meta?.audioTokens as number) ?? 0) / AUDIO_TOKENS_PER_SEC
      : 0;
    if (durationSec > 0 || audio.costUsd > 0) {
      await this.usage.record(durationSec, audio.costUsd).catch(() => {
        /* accounting must not fail a clip */
      });
    }
    if (!audio.ok) {
      return {
        ok: false,
        error: audio.error,
        errorStage: "audio_engine",
        tiebreakUsed: false,
        wantTiebreak: false,
        audioEngineTransient: isTransient(audio.error),
        durationSec,
        engines: { audio },
        timings,
        costUsd: audio.costUsd,
        notes: [],
      };
    }
    // The verdict carries reasoning scaffolding (secondary_tone, evidence fields)
    // that the strict output contract rejects — strip it, keep the contract fields.
    const {
      background_sounds_heard,
      customer_evidence,
      secondary_tone,
      language,
      ...contractFields
    } = audio.data;
    const validated = validate(repair(contractFields as unknown as Record<string, unknown>));
    if (!validated.ok) {
      return {
        ok: false,
        error: `baseline validation: ${validated.error}`,
        errorStage: "validate",
        tiebreakUsed: false,
        wantTiebreak: false,
        audioEngineTransient: false,
        durationSec,
        engines: { audio },
        timings,
        costUsd: audio.costUsd,
        notes: [],
      };
    }
    return {
      ok: true,
      result: validated.value,
      resultJson: toCanonicalJson(validated.value),
      agreement: undefined,
      tiebreakUsed: false,
      wantTiebreak: false,
      audioEngineTransient: false,
      language: audio.data.language,
      durationSec,
      engines: { audio },
      timings,
      costUsd: audio.costUsd,
      notes: ["baseline: single audio call, no fusion"],
    };
  }

  private rejected(reason: string, stage: string, started: number): ClipAnalysis {
    return {
      ok: false,
      error: reason,
      errorStage: stage,
      tiebreakUsed: false,
      wantTiebreak: false,
      audioEngineTransient: false,
      durationSec: 0,
      engines: {},
      costUsd: 0,
      notes: [],
      timings: {
        whisperMs: 0,
        geminiAudioMs: 0,
        textVoteMs: 0,
        tiebreakMs: 0,
        totalMs: Date.now() - started,
      },
    };
  }
}

const failed = <T>(error: string): EngineOutcome<T> => ({ ok: false, error, ms: 0, costUsd: 0 });

/** Keep full transcripts out of stored payloads (step-result size discipline). */
const preview = (s: AcousticSignals) => ({ ...s, transcript: s.transcript.slice(0, 400) });

const MIME: Record<string, string> = {
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  mp3: "audio/mp3",
  m4a: "audio/aac",
  aac: "audio/aac",
  flac: "audio/flac",
  webm: "audio/webm",
};

export function mimeFor(name: string): string {
  return MIME[name.toLowerCase().split(".").pop() ?? ""] ?? "application/octet-stream";
}
