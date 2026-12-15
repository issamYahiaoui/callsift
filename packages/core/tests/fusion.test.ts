import { describe, expect, it } from "vitest";
import { fuse, voteUsable, type FusionInput } from "../src/index";
import type { EngineOutcome } from "../src/index";
import type { AcousticSignals, AudioVerdict, TextVerdict } from "../src/index";

// ---------- fixtures: engine outcomes, not vendor payloads ----------
const audioOk = (over: Partial<AudioVerdict> = {}): EngineOutcome<AudioVerdict> => ({
  ok: true,
  ms: 1000,
  costUsd: 0.0005,
  meta: { audioTokens: 800 },
  data: {
    background_sounds_heard: "none",
    customer_evidence: "calm booking",
    emotional_tone: "neutral",
    emotional_intensity: "medium",
    background_noise_present: false,
    background_noise_type: "",
    background_noise_severity: "none",
    audio_quality: "clear",
    speaker_overlap_present: false,
    long_silence_present: false,
    confidence: 0.8,
    secondary_tone: "none",
    language: "english",
    ...over,
  },
});

const acousticOk = (over: Partial<AcousticSignals> = {}): EngineOutcome<AcousticSignals> => ({
  ok: true,
  ms: 500,
  costUsd: 0.0005,
  data: {
    transcript: "hello I would like to book a technician visit for my router thanks",
    wordCount: 12,
    durationSec: 60,
    language: "en",
    languageProb: 0.99,
    longestGapSec: 2,
    meanLogprob: -0.2,
    interruptionCount: 0,
    ...over,
  },
});

const textOk = (over: Partial<TextVerdict> = {}): EngineOutcome<TextVerdict> => ({
  ok: true,
  ms: 300,
  costUsd: 0.0002,
  data: { tone: "neutral", intensity: "medium", confidence: 0.7, ...over },
});

const failed = <T>(error = "engine down"): EngineOutcome<T> => ({
  ok: false,
  error,
  ms: 100,
  costUsd: 0,
});

const base: FusionInput = { audio: audioOk(), acoustic: acousticOk(), text: textOk() };

// ---------- tests ----------
describe("voteUsable", () => {
  it("gates on transcript length", () => {
    expect(voteUsable(acousticOk({ wordCount: 2 }), textOk())).toBe(false);
    expect(voteUsable(acousticOk(), textOk())).toBe(true);
  });

  it("gates on failed engines", () => {
    expect(voteUsable(failed<AcousticSignals>(), textOk())).toBe(false);
    expect(voteUsable(acousticOk(), failed<TextVerdict>())).toBe(false);
  });
});

describe("fuse — tone", () => {
  it("full agreement scores 1.0 and needs no tiebreak", () => {
    const f = fuse(base);
    if (!f.ok) throw new Error(f.error);
    expect(f.agreement).toBe(1);
    expect(f.wantTiebreak).toBe(false);
    expect(f.result.emotional_tone).toBe("neutral");
  });

  it("secondary flip: vote + the audio engine's own second choice concur -> adopt it", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "frustrated", secondary_tone: "neutral" }),
      text: textOk({ tone: "neutral", confidence: 0.7 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("neutral");
    expect(f.agreement).toBe(0.8);
  });

  it("a weak vote cannot trigger the flip", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "frustrated", secondary_tone: "neutral" }),
      text: textOk({ tone: "neutral", confidence: 0.5 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("frustrated");
    expect(f.agreement).toBe(0.75);
  });

  it("rare tones are never softened by concurrence", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "upset", secondary_tone: "frustrated", confidence: 0.8 }),
      text: textOk({ tone: "frustrated", confidence: 0.9 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("upset");
  });

  it("distressed is NEVER overruled by text (crying is acoustic, words can be plain)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "distressed", confidence: 0.85 }),
      text: textOk({ tone: "neutral", confidence: 0.9 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("distressed");
    expect(f.wantTiebreak).toBe(false);
  });

  it("far-text override: angry voice over cooperative words yields to the transcript", () => {
    // Synthetic case: background speech misattributed to a calm customer.
    const f = fuse({
      ...base,
      audio: audioOk({
        background_sounds_heard: "radio playing in the next room",
        emotional_tone: "upset",
        confidence: 0.8,
      }),
      text: textOk({ tone: "neutral", confidence: 0.8 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("neutral");
  });

  it("far-text override fires even on a LOW-confidence neutral vote (absence of anger evidence needs no confidence)", () => {
    // The voter reports low confidence exactly when emotion words are absent —
    // which is the signature of a genuine neutral, not a reason to distrust it.
    const f = fuse({
      ...base,
      audio: audioOk({
        background_sounds_heard: "radio playing in the next room",
        emotional_tone: "upset",
        confidence: 0.8,
      }),
      text: textOk({ tone: "neutral", confidence: 0.5 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("neutral");
  });

  it("far-text override does NOT fire without a second voice in the room: delivery-only anger is kept", () => {
    // The probe set's acted clips: angry delivery, neutral words, nothing else audible.
    const f = fuse({
      ...base,
      audio: audioOk({ background_sounds_heard: "none", emotional_tone: "upset", confidence: 0.8 }),
      text: textOk({ tone: "neutral", confidence: 0.8 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("upset");
    expect(f.notes.some((n) => n.startsWith("rare-class protection"))).toBe(true);
  });

  it("far-text override keeps intensity acoustic, capped at medium (the 'high' included the misattributed anger)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({
        background_sounds_heard: "radio playing in the next room",
        emotional_tone: "upset",
        emotional_intensity: "high",
        confidence: 0.8,
      }),
      text: textOk({ tone: "neutral", intensity: "low", confidence: 0.5 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_intensity).toBe("medium");
  });

  it("escalation to 'upset' carries intensity high (the trigger evidence is sustained by definition)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "frustrated", emotional_intensity: "medium" }),
      text: textOk({ tone: "upset", intensity: "medium", confidence: 0.7 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_intensity).toBe("high");
  });

  it("audible warmth survives a text 'neutral': satisfied never flips on absent thank-you words", () => {
    // Synthetic case: a secondary flip must not erase audible warmth.
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "satisfied", secondary_tone: "neutral", confidence: 0.8 }),
      text: textOk({ tone: "neutral", confidence: 0.9 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("satisfied");
  });

  it("upset still survives an ADJACENT text disagreement (the ear wins judgement calls)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "upset", confidence: 0.8 }),
      text: textOk({ tone: "frustrated", confidence: 0.9 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("upset");
  });

  it("outcome boundary: confident text 'satisfied' beats audio 'neutral' (booking lives in the words)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "neutral", confidence: 0.9 }),
      text: textOk({ tone: "satisfied", confidence: 0.8 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("satisfied");
  });

  it("outcome boundary needs a CONFIDENT vote — a weak 'satisfied' does not flip neutral", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "neutral", confidence: 0.9 }),
      text: textOk({ tone: "satisfied", confidence: 0.5 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("neutral");
  });

  it("text escalation: a confident vote one rung up the ladder is adopted", () => {
    // The ear under-rates borderline anger as "frustrated"; the words carry the
    // explicit evidence (exasperated repetition). One rung up, never more.
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "frustrated" }),
      text: textOk({ tone: "upset", confidence: 0.7 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("upset");
    expect(f.wantTiebreak).toBe(false);
  });

  it("escalation needs a confident vote — below 0.7 the ear's milder call stands", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "frustrated" }),
      text: textOk({ tone: "upset", confidence: 0.65 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("frustrated");
    expect(f.wantTiebreak).toBe(false);
  });

  it("an unsure audio 'upset' yields to confident text 'distressed' (one rung up)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "upset", confidence: 0.6 }),
      text: textOk({ tone: "distressed", confidence: 0.75 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("distressed");
  });

  it("hard disagreement with a CONFIDENT vote requests a tiebreak", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ confidence: 0.6 }),
      text: textOk({ tone: "frustrated", confidence: 0.8 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.wantTiebreak).toBe(true);
  });

  it("a weak vote never escalates (flaky voters must not spend tiebreak money)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ emotional_tone: "satisfied", confidence: 0.6 }),
      text: textOk({ tone: "distressed", confidence: 0.5 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.wantTiebreak).toBe(false);
    expect(f.result.emotional_tone).toBe("satisfied");
  });

  it("adopts the tiebreak verdict when one is supplied", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ confidence: 0.6 }),
      text: textOk({ tone: "frustrated", confidence: 0.8 }),
      tiebreak: audioOk({ emotional_tone: "frustrated" }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.tiebreakUsed).toBe(true);
    expect(f.result.emotional_tone).toBe("frustrated");
  });
});

describe("fuse — deterministic fields beat the LLM", () => {
  it("a gap past the threshold forces long_silence true", () => {
    const f = fuse({ ...base, acoustic: acousticOk({ longestGapSec: 12 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.long_silence_present).toBe(true);
  });

  it("a 6.3s gap stays below the calibrated threshold", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ long_silence_present: true }),
      acoustic: acousticOk({ longestGapSec: 6.3 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.long_silence_present).toBe(false);
  });

  it("clean transcription vetoes a severely_impaired claim", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "severely_impaired" }),
      acoustic: acousticOk({ meanLogprob: -0.1, wordCount: 40 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("slightly_impaired");
  });

  it("overlap is the audio engine's call: the Whisper interruption heuristic no longer nudges it true", () => {
    const f = fuse({ ...base, acoustic: acousticOk({ interruptionCount: 3 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.speaker_overlap_present).toBe(false);
  });
});

describe("fuse — degraded paths", () => {
  it("audio down + usable vote yields a low-confidence text-only result", () => {
    const f = fuse({ ...base, audio: failed<AudioVerdict>("gemini 500") });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.emotional_tone).toBe("neutral");
    expect(f.result.confidence).toBeLessThanOrEqual(0.35);
  });

  it("both engines down is an error, not a guess", () => {
    const f = fuse({
      audio: failed<AudioVerdict>(),
      acoustic: failed<AcousticSignals>(),
      text: failed<TextVerdict>(),
    });
    expect(f.ok).toBe(false);
  });

  it("an unusable vote falls back to the audio-only path", () => {
    const f = fuse({
      ...base,
      acoustic: acousticOk({ wordCount: 3 }),
      text: failed<TextVerdict>("skipped"),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.agreement).toBe(0.6);
  });
});

// ---------- codec floor: container evidence neither engine can see ----------
import calibration from "../src/calibration.json";
import type { OpusContainerStats } from "../src/index";

const cal = calibration as {
  codec_nb_severe_kbps: number;
  codec_nb_fraction: number;
  codec_slight_kbps: number;
};

/** A container-stats fixture at a given bitrate and narrowband share. */
const containerAt = (
  kbps: number,
  narrowbandFraction = 0,
  kbpsMedian = kbps,
  longestQuietRunSec = 0,
): OpusContainerStats => ({
  kbps,
  kbpsMedian,
  longestQuietRunSec,
  durationSec: 30,
  packets: 1500,
  bandwidth: {
    NB: Math.round(1500 * narrowbandFraction),
    MB: 0,
    WB: 1500 - Math.round(1500 * narrowbandFraction),
    SWB: 0,
    FB: 0,
  },
  mode: { SILK: 1500, HYBRID: 0, CELT: 0 },
  narrowbandFraction,
  inputSampleRate: 48000,
  channels: 1,
});

describe("fuse — codec floor", () => {
  it("dead air the ASR clock lost is recovered from the container: 15 s quiet run raises long_silence", () => {
    // Whisper reported a 1.2 s gap on a clip with 15 s of spliced silence (probe set).
    const f = fuse({
      ...base,
      audio: audioOk({ long_silence_present: false }),
      acoustic: acousticOk({ longestGapSec: 1.2 }),
      container: containerAt(14, 0, 24, 15),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.long_silence_present).toBe(true);
    expect(f.notes.some((n) => n.includes("near-empty packets"))).toBe(true);
  });

  it("a 6 s quiet run does not raise long_silence (an ordinary between-turn gap)", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ long_silence_present: false }),
      acoustic: acousticOk({ longestGapSec: 6.3 }),
      container: containerAt(24, 0, 24, 6.3),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.long_silence_present).toBe(false);
  });

  it("a call with hold time is not impaired: average bitrate under the floor, median packet at 24 kbps", () => {
    // 15 s of dead air spliced into a 24 kbps clip: average ~14 kbps (the probe set's
    // 5/5 false positives), median packet unchanged.
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      container: containerAt(14, 0, 24),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("clear");
    expect(f.notes.some((n) => n.startsWith("codec floor"))).toBe(false);
  });

  it("a starved encode is severely impaired even when both engines say clear", () => {
    // The 6 kbps re-encode: Whisper transcribes it, the audio LLM calls it clear.
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      container: containerAt(cal.codec_nb_severe_kbps - 2, 1),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("severely_impaired");
    expect(f.notes.some((n) => n.startsWith("codec floor"))).toBe(true);
  });

  it("an all-narrowband stream below the NB threshold is severely impaired", () => {
    const f = fuse({ ...base, container: containerAt(cal.codec_nb_severe_kbps - 1, 1) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("severely_impaired");
  });

  it("a low-but-not-starved wideband bitrate floors quality at slightly impaired", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      container: containerAt(cal.codec_slight_kbps - 1, 0),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("slightly_impaired");
  });

  it("a healthy bitrate leaves the engines' judgement untouched", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      container: containerAt(cal.codec_slight_kbps + 16, 0),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("clear");
    expect(f.notes.some((n) => n.startsWith("codec floor"))).toBe(false);
  });

  it("the ASR veto cannot undo the floor — codec damage survives a clean transcript", () => {
    // Audio says severely impaired; the veto would soften it to slightly because
    // Whisper transcribed cleanly; the container proves the damage, so severe stands.
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "severely_impaired" }),
      acoustic: acousticOk({ meanLogprob: -0.1, wordCount: 40 }),
      container: containerAt(cal.codec_nb_severe_kbps - 2, 1),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("severely_impaired");
  });

  it("dead air is not codec damage: near-zero bitrate but WIDEBAND with no speech stays clear", () => {
    // silence_only.ogg measured 1.2 kbps fullband; a starved encode would be narrowband.
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      acoustic: acousticOk({ wordCount: 0 }),
      container: containerAt(1.2, 0),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("clear");
    expect(f.notes.some((n) => n.startsWith("codec floor"))).toBe(false);
  });

  it("no container evidence (WAV, MP3) changes nothing", () => {
    const f = fuse({ ...base, audio: audioOk({ audio_quality: "clear" }), container: null });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("clear");
  });
});

// ---------- acoustic sidecar: measurements neither LLM engine can produce ----------
import type { EngineOutcome as Outcome, SidecarSignals } from "../src/index";

const sc = (
  calibration as unknown as {
    sidecar: {
      bak_present_max: number;
      bak_low_min: number;
      bak_medium_min: number;
      ovrl_slight_max: number;
      ovrl_severe_max: number;
      sig_impaired_max: number;
      overlap_min_fraction: number;
      yamnet_min_score: number;
      speech_min_fraction: number;
    };
  }
).sidecar;

/** A sidecar outcome. Defaults are a clean, speech-only clip: no rule fires. */
const sidecarOk = (
  over: {
    bak?: number;
    sig?: number;
    ovrl?: number;
    quiet?: { label: string; score: number }[];
    overlapFraction?: number;
    speechFraction?: number;
    dnsmos?: null;
    overlap?: null;
  } = {},
): Outcome<SidecarSignals> => {
  const bak = over.bak ?? 4.15,
    sig = over.sig ?? 3.54,
    ovrl = over.ovrl ?? 3.31;
  return {
    ok: true,
    ms: 3800,
    costUsd: 0.00014,
    data: {
      schema: 1,
      decode: {
        durationSec: 48,
        sampleRate: 16000,
        samples: 768000,
        sourceSampleRate: 48000,
        sourceChannels: 2,
        sourceCodec: "opus",
        sourceFormat: "ogg",
      },
      truncated: false,
      dnsmos:
        over.dnsmos === null
          ? null
          : {
              sig,
              bak,
              ovrl,
              bakMin: bak,
              ovrlMin: ovrl,
              windowsScored: 8,
              windowsAvailable: 25,
              windows: [{ tSec: 0, sig, bak, ovrl }],
            },
      yamnet: {
        frames: 72,
        quietFrames: 14,
        top: [{ label: "Speech", score: 0.78 }],
        quiet: over.quiet ?? [
          { label: "Silence", score: 0.79 },
          { label: "Speech", score: 0.13 },
        ],
      },
      overlap:
        over.overlap === null
          ? null
          : {
              fraction: over.overlapFraction ?? 0,
              seconds: 0,
              speechFraction: over.speechFraction ?? 0.7,
              frames: 2059,
              frameSec: 0.017,
              chunks: 4,
            },
      ser: null,
      cpuMs: 7000,
      wallMs: 3800,
    },
  };
};

describe("fuse — sidecar absent is the shipped system", () => {
  it("omitting the sidecar reproduces today's output byte for byte", () => {
    const withoutKey = fuse(base);
    const withNull = fuse({ ...base, sidecar: null });
    const withUndefined = fuse({ ...base, sidecar: undefined });
    if (!withoutKey.ok || !withNull.ok || !withUndefined.ok) throw new Error("fusion failed");
    expect(withNull.resultJson).toBe(withoutKey.resultJson);
    expect(withUndefined.resultJson).toBe(withoutKey.resultJson);
    expect(withNull.notes).toEqual(withoutKey.notes);
    expect(withNull.agreement).toBe(withoutKey.agreement);
  });

  it("a clip the codec floor already judged is unaffected by a null sidecar", () => {
    const floored = {
      ...base,
      audio: audioOk({ audio_quality: "clear" as const }),
      container: containerAt(6, 1),
    };
    const withoutKey = fuse(floored);
    const withNull = fuse({ ...floored, sidecar: null });
    if (!withoutKey.ok || !withNull.ok) throw new Error("fusion failed");
    expect(withNull.resultJson).toBe(withoutKey.resultJson);
    expect(withNull.notes).toEqual(withoutKey.notes);
  });

  it("a clean sidecar reading changes nothing either — no rule fires on good audio", () => {
    const withoutKey = fuse(base);
    const clean = fuse({ ...base, sidecar: sidecarOk() });
    if (!withoutKey.ok || !clean.ok) throw new Error("fusion failed");
    expect(clean.resultJson).toBe(withoutKey.resultJson);
    expect(clean.notes).toEqual(withoutKey.notes);
  });

  it("a FAILED sidecar leaves every field alone but says so", () => {
    const f = fuse({
      ...base,
      sidecar: failed<SidecarSignals>("sidecar: timed out after 45000ms"),
    });
    const baseline = fuse(base);
    if (!f.ok || !baseline.ok) throw new Error("fusion failed");
    expect(f.resultJson).toBe(baseline.resultJson);
    expect(f.notes.some((n) => n.startsWith("acoustic sidecar unavailable"))).toBe(true);
  });
});

describe("fuse — sidecar noise", () => {
  it("BAK below the threshold raises noise the audio engine did not report", () => {
    const f = fuse({ ...base, sidecar: sidecarOk({ bak: sc.bak_present_max - 0.2 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_present).toBe(true);
    expect(f.notes.some((n) => n.startsWith("sidecar noise:"))).toBe(true);
  });

  it("the 5 dB overlay the audio engine calls clean comes back high", () => {
    // Our own measurement of eval/data/noisy.ogg: BAK 2.07, SIG 3.25, OVRL 2.06.
    // The severity bands are fitted on SNR buckets (eval/report-sidecar.md), and
    // 5 dB and under reads as high.
    const f = fuse({ ...base, sidecar: sidecarOk({ bak: 2.07, sig: 3.25, ovrl: 2.06 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_present).toBe(true);
    expect(f.result.background_noise_severity).toBe("high");
  });

  it("each BAK band maps to its severity", () => {
    const at = (bak: number) => {
      const f = fuse({ ...base, sidecar: sidecarOk({ bak }) });
      if (!f.ok) throw new Error(f.error);
      return f.result.background_noise_severity;
    };
    expect(at(sc.bak_present_max - 0.01)).toBe("low");
    expect(at(sc.bak_low_min - 0.01)).toBe("medium");
    expect(at(sc.bak_medium_min - 0.01)).toBe("high");
  });

  it("BAK at or above the threshold leaves a clean line clean", () => {
    const f = fuse({ ...base, sidecar: sidecarOk({ bak: sc.bak_present_max + 0.1 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_present).toBe(false);
    expect(f.notes.some((n) => n.startsWith("sidecar"))).toBe(false);
  });

  it("severity takes the MORE severe of engine and measurement", () => {
    const engineSaysMedium = audioOk({
      background_noise_present: true,
      background_noise_type: "music",
      background_noise_severity: "medium",
    });
    // Measurement reads "low" (BAK in the 2.8-3.5 band): the engine's medium wins.
    const kept = fuse({
      ...base,
      audio: engineSaysMedium,
      sidecar: sidecarOk({ bak: sc.bak_low_min + 0.1 }),
    });
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.result.background_noise_severity).toBe("medium");

    // Measurement reads "high" (BAK below 2.0): it wins.
    const raised = fuse({
      ...base,
      audio: engineSaysMedium,
      sidecar: sidecarOk({ bak: sc.bak_medium_min - 0.1 }),
    });
    if (!raised.ok) throw new Error(raised.error);
    expect(raised.result.background_noise_severity).toBe("high");
    expect(raised.notes.some((n) => n.startsWith("sidecar severity:"))).toBe(true);
  });

  it("a silence-only clip never grows a background: DNSMOS scores SPEECH", () => {
    // Measured: silence_only.ogg scores BAK 3.47, under the 3.5 threshold.
    const f = fuse({
      ...base,
      acoustic: acousticOk({ wordCount: 0, transcript: "" }),
      text: failed<TextVerdict>("skipped: transcript too short"),
      sidecar: sidecarOk({ bak: 3.47, sig: 2.51, ovrl: 1.84, speechFraction: 0 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_present).toBe(false);
    expect(f.result.audio_quality).toBe("clear");
  });

  it("a failed DNSMOS head degrades that signal only", () => {
    const f = fuse({ ...base, sidecar: sidecarOk({ dnsmos: null, overlapFraction: 0.9 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_present).toBe(false);
    expect(f.result.speaker_overlap_present).toBe(true); // the other head still counts
  });
});

describe("fuse — sidecar noise type", () => {
  const tv = [
    { label: "Silence", score: 0.4 },
    { label: "Television", score: 0.31 },
  ];

  it("names the noise from the quiet frames when the measurement raised it", () => {
    const f = fuse({ ...base, sidecar: sidecarOk({ bak: 3.0, quiet: tv }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_type).toBe("TV");
    expect(f.notes.some((n) => n.startsWith("sidecar noise type:"))).toBe(true);
  });

  it("maps a white-noise overlay onto the prompt's word for it", () => {
    const f = fuse({
      ...base,
      sidecar: sidecarOk({
        bak: 2.1,
        quiet: [
          { label: "Noise", score: 0.49 },
          { label: "Static", score: 0.22 },
        ],
      }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_type).toBe("static");
  });

  it("leaves the engine's own wording alone when the engine heard the source itself", () => {
    const f = fuse({
      ...base,
      audio: audioOk({
        background_noise_present: true,
        background_noise_type: "crackling static",
        background_noise_severity: "medium",
      }),
      sidecar: sidecarOk({ bak: 4.0, quiet: tv }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_type).toBe("crackling static");
  });

  it("fills an empty type even when the ENGINE raised the noise", () => {
    const f = fuse({
      ...base,
      audio: audioOk({
        background_noise_present: true,
        background_noise_type: "",
        background_noise_severity: "low",
      }),
      sidecar: sidecarOk({ bak: 4.0, quiet: tv }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_type).toBe("TV");
  });

  it("a weak tag names nothing — 521 AudioSet classes will always offer SOMETHING", () => {
    const f = fuse({
      ...base,
      sidecar: sidecarOk({
        bak: 3.0,
        quiet: [{ label: "Television", score: sc.yamnet_min_score - 0.01 }],
      }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_type).toBe("unidentified noise"); // the contract's repair, not a guess
  });

  it("Speech and Silence are never noise types", () => {
    const f = fuse({
      ...base,
      sidecar: sidecarOk({
        bak: 3.0,
        quiet: [
          { label: "Silence", score: 0.99 },
          { label: "Speech", score: 0.9 },
        ],
      }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.background_noise_type).toBe("unidentified noise");
  });
});

describe("fuse — sidecar quality", () => {
  it("a degraded SPEECH signal raises impairment", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      sidecar: sidecarOk({ sig: sc.sig_impaired_max - 0.5, ovrl: sc.ovrl_slight_max - 0.1 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("slightly_impaired");
    expect(f.notes.some((n) => n.startsWith("sidecar quality:"))).toBe(true);
  });

  it("OVRL below the severe band goes straight to severely impaired", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      sidecar: sidecarOk({ sig: sc.sig_impaired_max - 0.5, ovrl: sc.ovrl_severe_max - 0.1 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("severely_impaired");
  });

  it("a NOISY room never reduces audio quality — that is the prompt's own rule", () => {
    // A noise overlay: OVRL collapses to 2.06, but SIG stays above the impaired
    // cut because the speech itself is intact. Quality must stay clear; the noise
    // fields carry it.
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      sidecar: sidecarOk({ bak: 2.07, sig: sc.sig_impaired_max + 0.05, ovrl: 2.06 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("clear");
    expect(f.result.background_noise_present).toBe(true);
  });

  it("never downgrades: a severe verdict survives a healthy measurement", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "severely_impaired" }),
      acoustic: acousticOk({ meanLogprob: -0.9 }), // no ASR veto
      sidecar: sidecarOk(),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("severely_impaired");
  });

  it("cannot undo the codec floor", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ audio_quality: "clear" }),
      container: containerAt(6, 1),
      sidecar: sidecarOk(),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.audio_quality).toBe("severely_impaired");
  });
});

describe("fuse — sidecar overlap", () => {
  it("a measured overlap fraction above the threshold sets overlap true", () => {
    const f = fuse({
      ...base,
      sidecar: sidecarOk({ overlapFraction: sc.overlap_min_fraction + 0.005 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.speaker_overlap_present).toBe(true);
    expect(f.notes.some((n) => n.startsWith("sidecar overlap:"))).toBe(true);
  });

  it("below the threshold it stays out of the way", () => {
    const f = fuse({
      ...base,
      sidecar: sidecarOk({ overlapFraction: sc.overlap_min_fraction - 0.005 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.speaker_overlap_present).toBe(false);
    expect(f.notes.some((n) => n.startsWith("sidecar overlap:"))).toBe(false);
  });

  it("raise-only: it can never silence an overlap the audio engine heard", () => {
    const f = fuse({
      ...base,
      audio: audioOk({ speaker_overlap_present: true }),
      sidecar: sidecarOk({ overlapFraction: 0 }),
    });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.speaker_overlap_present).toBe(true);
  });

  it("a failed overlap head leaves the other signals working", () => {
    const f = fuse({ ...base, sidecar: sidecarOk({ overlap: null, bak: 2.5 }) });
    if (!f.ok) throw new Error(f.error);
    expect(f.result.speaker_overlap_present).toBe(false);
    expect(f.result.background_noise_present).toBe(true);
  });
});
