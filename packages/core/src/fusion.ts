// Rule fusion: combines the audio verdict, deterministic acoustic signals and the
// independent text vote into the final contract. Pure — engine-agnostic, no I/O.
//
// Precedence, in order of trust:
//   1. deterministic measurements (silence from ASR gaps, quality veto) beat the LLM
//   2. acoustic fields (noise, quality, overlap) come from the engine that can HEAR
//   3. tone blends audio + text, protecting rare classes from majority suppression
import calibration from "./calibration.json" with { type: "json" };
import { repair, validate, toCanonicalJson } from "./contract";
import type { EngineOutcome, SidecarSignals } from "./ports";
import type { AcousticSignals, AnalysisResult, AudioVerdict, TextVerdict, Tone } from "./types";
import type { OpusContainerStats } from "./opus";

export type FusionInput = {
  audio: EngineOutcome<AudioVerdict>;
  acoustic: EngineOutcome<AcousticSignals>;
  text: EngineOutcome<TextVerdict>;
  tiebreak?: EngineOutcome<AudioVerdict>;
  /** Decode-free Ogg/Opus stats; null/undefined for other containers. */
  container?: OpusContainerStats | null;
  /**
   * Acoustic sidecar outcome, or null/undefined when the ACOUSTIC_SIDECAR flag
   * is off. Absent means NO EVIDENCE — never evidence of absence — so every
   * output is identical to the two-engine system. A FAILED outcome is passed in
   * deliberately: it earns a fusion note, so a clip analysed without the
   * sidecar's measurements can never be mistaken for one analysed with them.
   */
  sidecar?: EngineOutcome<SidecarSignals> | null;
};

export type FusionOutput =
  | {
      ok: true;
      result: AnalysisResult;
      resultJson: string;
      agreement: number;
      tiebreakUsed: boolean;
      /** Fusion would escalate; the caller enforces the per-batch tiebreak budget. */
      wantTiebreak: boolean;
      notes: string[];
    }
  | { ok: false; error: string };

type Calibration = {
  silence_threshold_s: number;
  quality_veto_logprob: number;
  text_vote_min_words: number;
  text_vote_min_lang_prob: number;
  confidence: {
    base: number;
    w_agree: number;
    w_llm: number;
    w_text: number;
    p_quality: number;
    p_conflict: number;
    curve: [number, number][];
  };
  tiebreak_batch_fraction: number;
  /** Codec floor: bandwidth/bitrate thresholds below which impairment is a fact, not a judgement. */
  codec_nb_severe_kbps: number;
  codec_nb_fraction: number;
  codec_slight_kbps: number;
  /**
   * Acoustic sidecar. Fitted on the probe set's measured signals by
   * eval/calibrate_sidecar.py (each fit and its held-out accuracy are in
   * eval/report-sidecar.md); the three it cannot test keep their earlier values.
   */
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
};

const cal = calibration as unknown as Calibration;

export const TIEBREAK_BATCH_FRACTION = cal.tiebreak_batch_fraction;

/** Shared so the service and fusion cannot disagree about when a vote is usable. */
export const MIN_TRANSCRIPT_WORDS = cal.text_vote_min_words;

/** Tones that must never be softened by majority agreement (macro-F1 protection). */
const RARE_TONES = new Set<Tone>(["upset", "distressed"]);

/** Neighbouring classes that routinely blur; disagreement across them isn't "hard". */
const ADJACENT = new Set(["neutral|satisfied", "frustrated|upset", "upset|distressed"]);

/** Severity ladder for the negative tones (neutral/satisfied share rung 0). */
const SEVERITY: Record<Tone, number> = {
  neutral: 0,
  satisfied: 0,
  frustrated: 1,
  upset: 2,
  distressed: 3,
};

const AGREEMENT = {
  full: 1.0,
  secondaryFlip: 0.8,
  secondaryConcur: 0.75,
  outcomeFlip: 0.75,
  textEscalation: 0.7,
  rareProtected: 0.7,
  farTextOverride: 0.65,
  adjacent: 0.65,
  audioOnly: 0.6,
  tiebreakResolved: 0.7,
  unresolved: 0.4,
  hardConflict: 0.45,
} as const;

const isAdjacent = (a: Tone, b: Tone) => ADJACENT.has(`${a}|${b}`) || ADJACENT.has(`${b}|${a}`);

/** Did the audio engine itself report another voice in the room (TV, radio, people)? */
const BACKGROUND_SPEECH =
  /\b(tv|television|radio|voices?|chatter|talking|conversation|people|crowd|announcer|speech)\b/i;
const hearsBackgroundSpeech = (v: AudioVerdict) =>
  BACKGROUND_SPEECH.test(`${v.background_sounds_heard ?? ""} ${v.background_noise_type ?? ""}`);

/** Is the transcript trustworthy enough for its vote to count? */
export function voteUsable(
  acoustic: EngineOutcome<AcousticSignals>,
  text: EngineOutcome<TextVerdict>,
): boolean {
  if (!text.ok || !acoustic.ok) return false;
  const s = acoustic.data;
  if (s.wordCount < cal.text_vote_min_words) return false;
  return !(s.languageProb > 0 && s.languageProb < cal.text_vote_min_lang_prob);
}

export function fuse({
  audio,
  acoustic,
  text,
  tiebreak,
  container,
  sidecar,
}: FusionInput): FusionOutput {
  const notes: string[] = [];
  const signals = acoustic.ok ? acoustic.data : null;
  const useVote = voteUsable(acoustic, text);

  if (!audio.ok) return degradedPath(audio.error, signals, text, useVote, notes);

  const verdict = audio.data;
  if (!useVote && !text.ok) notes.push(`text vote unusable: ${text.error}`);

  const tone = resolveTone(verdict, text, useVote, tiebreak, notes);
  const acousticFields = resolveAcoustics(verdict, signals, container ?? null, sidecar, notes);
  const confidence = scoreConfidence({
    agreement: tone.agreement,
    audioConfidence: verdict.confidence,
    textConfidence: useVote && text.ok ? text.data.confidence : null,
    quality: acousticFields.audio_quality,
    unresolved: tone.agreement === AGREEMENT.unresolved,
  });

  return finalize(
    {
      ...acousticFields,
      emotional_tone: tone.value,
      emotional_intensity: tone.intensity,
      confidence,
    },
    {
      agreement: tone.agreement,
      tiebreakUsed: tone.tiebreakUsed,
      wantTiebreak: tone.wantTiebreak,
      notes,
    },
  );
}

// ---------- tone ----------
type ToneDecision = {
  value: Tone;
  intensity: AnalysisResult["emotional_intensity"];
  agreement: number;
  wantTiebreak: boolean;
  tiebreakUsed: boolean;
};

function resolveTone(
  verdict: AudioVerdict,
  text: EngineOutcome<TextVerdict>,
  useVote: boolean,
  tiebreak: EngineOutcome<AudioVerdict> | undefined,
  notes: string[],
): ToneDecision {
  const base = {
    value: verdict.emotional_tone,
    intensity: verdict.emotional_intensity,
    wantTiebreak: false,
    tiebreakUsed: false,
  };
  if (!useVote || !text.ok) return { ...base, agreement: AGREEMENT.audioOnly };

  const vote = text.data;
  if (vote.tone === verdict.emotional_tone) return { ...base, agreement: AGREEMENT.full };

  // The text vote and the audio engine's OWN second choice concur: two independent
  // signals outvote one primary — but never for a rare tone, never on a weak vote,
  // and never to erase audible warmth: a transcript can only measure the ABSENCE of
  // thank-you words, and a warm delivery needs none, so satisfied never flips to
  // neutral on a text vote.
  if (vote.tone === verdict.secondary_tone) {
    const neutralizesWarmth = verdict.emotional_tone === "satisfied" && vote.tone === "neutral";
    if (!RARE_TONES.has(verdict.emotional_tone) && !neutralizesWarmth && vote.confidence >= 0.6) {
      notes.push(`secondary flip: audio "${verdict.emotional_tone}" -> agreed "${vote.tone}"`);
      return { ...base, value: vote.tone, agreement: AGREEMENT.secondaryFlip };
    }
    return { ...base, agreement: AGREEMENT.secondaryConcur };
  }

  // neutral -> satisfied is an OUTCOME boundary the words can prove: explicit
  // thanks, appreciation, a booked appointment. A confident text vote wins in THAT
  // direction only — the reverse (text "neutral" vs audio "satisfied") is absence
  // of evidence, and the ear beats absence.
  if (verdict.emotional_tone === "neutral" && vote.tone === "satisfied" && vote.confidence >= 0.7) {
    notes.push(
      `outcome boundary: text "${vote.tone}" over audio "${verdict.emotional_tone}" (explicit lexical evidence of a positive close)`,
    );
    return { ...base, value: vote.tone, agreement: AGREEMENT.outcomeFlip };
  }

  if (RARE_TONES.has(verdict.emotional_tone) && verdict.confidence >= 0.7) {
    // Protection holds against ADJACENT text disagreement (upset vs frustrated is a
    // judgement call the ear should win). But "upset" with a text vote TWO OR MORE
    // classes away — an angry voice over a fully cooperative transcript — is the
    // signature of misattributed background speech (a TV, another person in the
    // room), and the transcript wins. No vote-confidence gate here: what the
    // transcript establishes is the ABSENCE of anger evidence, which it measures
    // reliably — and the voter is instructed to report low confidence exactly when
    // emotion words are absent, so a confidence gate can never pass for a genuine
    // neutral. This never applies to "distressed": crying is acoustic and needs no
    // words, so text can never overrule it.
    // The rule's premise is a second voice in the room, so it now requires the
    // audio engine to have HEARD one (TV, radio, other voices) rather than
    // inferring it from the disagreement alone. Measured on the probe set: with
    // no such evidence the override fired on delivery-only anger and caused 3 of
    // 5 tone regressions plus both intensity regressions.
    if (
      verdict.emotional_tone === "upset" &&
      !isAdjacent(verdict.emotional_tone, vote.tone) &&
      hearsBackgroundSpeech(verdict)
    ) {
      notes.push(
        `far-text override: audio "${verdict.emotional_tone}" replaced by text "${vote.tone}" (angry delivery over cooperative words, with ${verdict.background_sounds_heard || verdict.background_noise_type} audible -> background-speech attribution)`,
      );
      // Intensity stays acoustic — the vote's "low" measures absent emotion WORDS,
      // not a flat voice. But the audio's rating included the misattributed anger,
      // so "high" cannot stand: cap at medium.
      const intensity =
        verdict.emotional_intensity === "high" ? "medium" : verdict.emotional_intensity;
      return { ...base, value: vote.tone, intensity, agreement: AGREEMENT.farTextOverride };
    }
    notes.push(
      `rare-class protection: kept audio "${verdict.emotional_tone}" over text "${vote.tone}"`,
    );
    return { ...base, agreement: AGREEMENT.rareProtected };
  }

  if (isAdjacent(verdict.emotional_tone, vote.tone)) {
    // Escalation, mirror-image of rare-class protection: on the negative ladder the
    // ear routinely under-rates by one rung (borderline anger heard as "frustrated")
    // while the WORDS carry explicit evidence — exasperated repetition, direct anger.
    // A confident text vote one rung UP is adopted; it can never move more than one
    // rung, and the milder direction never flips (protection already covers it).
    if (SEVERITY[vote.tone] > SEVERITY[verdict.emotional_tone] && vote.confidence >= 0.7) {
      notes.push(
        `text escalation: audio "${verdict.emotional_tone}" raised to "${vote.tone}" (confident lexical evidence one rung up the severity ladder)`,
      );
      // The lexical evidence that justifies escalating to "upset" is SUSTAINED
      // (exasperated repetition, re-demanding) — and sustained anger is intensity
      // high by the calibrated definition the audio engine itself applies.
      const intensity = vote.tone === "upset" ? "high" : base.intensity;
      return { ...base, value: vote.tone, intensity, agreement: AGREEMENT.textEscalation };
    }
    notes.push(`adjacent disagreement: audio "${verdict.emotional_tone}" vs text "${vote.tone}"`);
    return { ...base, agreement: AGREEMENT.adjacent };
  }

  // Hard disagreement → escalate — but only on a CONFIDENT vote. Text voters are
  // the noisiest engine in the stack; a shaky disagreement is not worth a paid
  // second audio pass, and a wrong-but-confident-sounding tiebreak can poison a
  // correct audio verdict.
  if (vote.confidence < 0.75) {
    notes.push(
      `weak-vote disagreement ignored: text "${vote.tone}" (conf ${vote.confidence}) vs audio "${verdict.emotional_tone}"`,
    );
    return { ...base, agreement: AGREEMENT.hardConflict };
  }
  if (tiebreak?.ok) {
    const resolved = tiebreak.data;
    notes.push(
      `tiebreak chose "${resolved.emotional_tone}" (audio "${verdict.emotional_tone}", text "${vote.tone}")`,
    );
    const known =
      resolved.emotional_tone === verdict.emotional_tone || resolved.emotional_tone === vote.tone;
    return {
      value: resolved.emotional_tone,
      intensity: resolved.emotional_intensity,
      agreement: known ? AGREEMENT.tiebreakResolved : AGREEMENT.unresolved,
      wantTiebreak: true,
      tiebreakUsed: true,
    };
  }
  if (tiebreak && !tiebreak.ok) notes.push(`tiebreak failed: ${tiebreak.error}; kept audio tone`);
  return { ...base, agreement: AGREEMENT.hardConflict, wantTiebreak: true };
}

// ---------- acoustic fields ----------
function resolveAcoustics(
  verdict: AudioVerdict,
  signals: AcousticSignals | null,
  container: OpusContainerStats | null,
  sidecar: EngineOutcome<SidecarSignals> | null | undefined,
  notes: string[],
) {
  let longSilence = verdict.long_silence_present;
  if (signals && signals.durationSec > 0) {
    longSilence = signals.longestGapSec >= cal.silence_threshold_s;
    if (longSilence !== verdict.long_silence_present) {
      notes.push(
        `silence override: longest gap ${signals.longestGapSec}s vs ${cal.silence_threshold_s}s threshold`,
      );
    }
  }
  // ASR segment timestamps are not a reliable clock: on the probe set Whisper's
  // VAD filter collapsed a 15 s spliced gap to ~1 s on 3 of 5 clips. The
  // container keeps its own clock — dead air encodes as a run of near-empty
  // packets — so a long quiet run in the bytes is evidence in the same direction.
  // Raise-only: an encoder that does not shrink silence simply contributes nothing.
  if (!longSilence && container && container.longestQuietRunSec >= cal.silence_threshold_s) {
    longSilence = true;
    notes.push(
      `silence override: ${container.longestQuietRunSec.toFixed(1)}s run of near-empty packets in the container (ASR gap ${signals?.longestGapSec ?? "n/a"}s)`,
    );
  }

  let quality = verdict.audio_quality;
  if (
    signals &&
    quality === "severely_impaired" &&
    signals.meanLogprob > cal.quality_veto_logprob &&
    signals.wordCount > 10
  ) {
    quality = "slightly_impaired";
    notes.push("quality veto: ASR transcribed cleanly, downgraded impairment claim");
  }

  // Codec floor. Damage from a starved encode is invisible to both engines —
  // Whisper survives it (so the veto above says "clean") and the audio LLM
  // calls a 6 kbps re-encode "clear" — but it is written in the container.
  // Bandwidth, not bitrate alone, is the tell: a starved encode forces the
  // codec down to narrowband SILK (measured: 5.2 kbps, 100% NB), while dead
  // air also yields a tiny bitrate but stays wideband (measured: 1.2 kbps, FB).
  // This signal can only RAISE impairment, sits after the veto so a clean
  // transcript cannot undo it, and the milder floor needs speech present so a
  // quiet clip is never called impaired for being quiet.
  // The rate that matters is the MEDIAN packet's: silence/DTX packets are 1–3
  // bytes, so a call with hold time drags the AVERAGE under 16 kbps and — measured
  // on the probe set — got reported "slightly impaired" on 5/5 clips with 15 s of
  // dead air spliced in. The median packet is a speech packet; it does not move.
  if (container && container.kbpsMedian > 0) {
    const nb = container.narrowbandFraction;
    const kb = container.kbpsMedian;
    const speech = !!signals && signals.wordCount >= cal.text_vote_min_words;
    if (nb >= cal.codec_nb_fraction && kb < cal.codec_nb_severe_kbps) {
      if (quality !== "severely_impaired") {
        quality = "severely_impaired";
        notes.push(
          `codec floor: ${kb.toFixed(1)} kbps (median packet), ${Math.round(nb * 100)}% narrowband -> severely impaired`,
        );
      }
    } else if (speech && kb < cal.codec_slight_kbps && quality === "clear") {
      quality = "slightly_impaired";
      notes.push(
        `codec floor: ${kb.toFixed(1)} kbps (median packet) with speech -> at least slightly impaired`,
      );
    }
  }

  // Overlap comes from the audio engine alone. A Whisper "near-adjacent segment
  // starts" heuristic used to nudge it true; on the out-of-domain probe set it
  // fired on 12 of 15 genuine turn-taking conversations with zero overlap (2 true
  // positives bought with 12 false ones; the audio engine alone was 15/15 on
  // those negatives). It had been added on a single anecdote. Removed 2026-09-11.
  const overlap = verdict.speaker_overlap_present;

  return applySidecar(
    {
      background_noise_present: verdict.background_noise_present,
      background_noise_type: verdict.background_noise_type,
      background_noise_severity: verdict.background_noise_severity,
      audio_quality: quality,
      speaker_overlap_present: overlap,
      long_silence_present: longSilence,
    },
    sidecar,
    signals,
    notes,
  );
}

// ---------- acoustic sidecar ----------
export type AcousticFields = {
  background_noise_present: boolean;
  background_noise_type: string;
  background_noise_severity: AnalysisResult["background_noise_severity"];
  audio_quality: AnalysisResult["audio_quality"];
  speaker_overlap_present: boolean;
  long_silence_present: boolean;
};

const SEVERITY_RANK: Record<AnalysisResult["background_noise_severity"], number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

/**
 * AudioSet class -> the vocabulary the prompt actually uses ("TV", "music",
 * "static", "office chatter", "road noise", "typing"). Explicit and small on
 * purpose: YAMNet knows 521 classes and a fuzzy mapping would invent noise types
 * the output schema never asked for. Anything not in this table leaves the engine's own
 * wording alone. "Speech" and "Silence" are deliberately absent — neither is a
 * background noise TYPE.
 */
const YAMNET_NOISE_TYPE: Record<string, string> = {
  Television: "TV",
  Radio: "TV",
  Music: "music",
  "Musical instrument": "music",
  Singing: "music",
  Static: "static",
  "White noise": "static",
  "Pink noise": "static",
  Noise: "static",
  Hiss: "static",
  Hum: "static",
  "Mains hum": "static",
  Chatter: "office chatter",
  "Hubbub, speech noise, speech babble": "office chatter",
  Crowd: "office chatter",
  Babbling: "office chatter",
  "Traffic noise, roadway noise": "road noise",
  "Motor vehicle (road)": "road noise",
  Vehicle: "road noise",
  Car: "road noise",
  "Car passing by": "road noise",
  Truck: "road noise",
  Engine: "road noise",
  Typing: "typing",
  "Computer keyboard": "typing",
  Typewriter: "typing",
  Writing: "typing",
};

/**
 * Rules driven by the acoustic sidecar's MEASUREMENTS. Same stance as every
 * other deterministic signal here: raise-only. Each rule can add a claim the
 * engines missed (noise the audio LLM did not hear, overlap nobody can hear
 * without diarization) but none can erase one they made — a model that hears
 * something the measurement missed is the common case, not the error case.
 *
 * Absent or failed sidecar => the fields pass through untouched, so the shipped
 * two-engine behaviour is exactly preserved.
 *
 * Exported for the calibration replay (tests/sidecar-replay.test.ts), which runs
 * the probe set's stored answers and measurements through these exact rules.
 */
export function applySidecar(
  fields: AcousticFields,
  sidecar: EngineOutcome<SidecarSignals> | null | undefined,
  signals: AcousticSignals | null,
  notes: string[],
): AcousticFields {
  if (!sidecar) return fields;
  if (!sidecar.ok) {
    notes.push(
      `acoustic sidecar unavailable (${sidecar.error}); noise, quality and overlap rest on the engines alone`,
    );
    return fields;
  }

  const s = sidecar.data;
  const c = cal.sidecar;
  const out = { ...fields };

  // DNSMOS scores SPEECH quality. With no speech in the clip its BAK is not a
  // statement about a background — measured: a silence-only clip scores BAK
  // 3.47, which would otherwise invent background noise out of dead air. Either
  // witness will do: the ASR's word count, or the sidecar's own speech fraction
  // when the ASR is unavailable.
  const hasSpeech =
    (!!signals && signals.wordCount >= cal.text_vote_min_words) ||
    (s.overlap != null && s.overlap.speechFraction >= c.speech_min_fraction);

  let raisedByBak = false;
  if (s.dnsmos && hasSpeech) {
    const { bak, ovrl, sig } = s.dnsmos;

    // BAK is background INTRUSIVENESS: 4.15 clean, 1.52 at 5 dB SNR in the
    // research sweep — the exact overlay the audio LLM reports as clean.
    if (bak < c.bak_present_max && !out.background_noise_present) {
      out.background_noise_present = true;
      raisedByBak = true;
      notes.push(
        `sidecar noise: DNSMOS BAK ${bak.toFixed(2)} is below ${c.bak_present_max} — audible background the audio engine did not report`,
      );
    }

    // Severity is the more severe of the two readings; the ear can hear a noise
    // the score under-rates, so this only ever climbs.
    if (out.background_noise_present) {
      const measured = bakSeverity(bak, c);
      if (SEVERITY_RANK[measured] > SEVERITY_RANK[out.background_noise_severity]) {
        notes.push(
          `sidecar severity: DNSMOS BAK ${bak.toFixed(2)} reads "${measured}", above the engine's "${out.background_noise_severity}"`,
        );
        out.background_noise_severity = measured;
      }
    }

    // OVRL drags quality down; SIG is the axis that says WHY. The prompt is
    // explicit that background noise must not reduce audio_quality while speech
    // stays intelligible, and the research sweep shows the two axes separate
    // exactly that way (5 dB noise: BAK 1.52 but SIG still 3.40). So the quality
    // rule fires only when the SPEECH ITSELF is degraded, never on a noisy room.
    // Raise-only, and after the codec floor so it cannot undo it.
    if (sig < c.sig_impaired_max) {
      const worse =
        ovrl < c.ovrl_severe_max
          ? "severely_impaired"
          : ovrl < c.ovrl_slight_max
            ? "slightly_impaired"
            : null;
      if (worse && QUALITY_RANK[worse] > QUALITY_RANK[out.audio_quality]) {
        notes.push(
          `sidecar quality: DNSMOS OVRL ${ovrl.toFixed(2)} with SIG ${sig.toFixed(2)} — the speech signal itself is degraded, not just the room`,
        );
        out.audio_quality = worse;
      }
    }
  }

  // Overlap: the only true overlapped-speech detector in the stack. Published
  // OSD F1 is 60-75 (arxiv 2104.04045), so it nudges TRUE and never false —
  // the same stance as the ASR interruption heuristic it backs up.
  if (s.overlap && !out.speaker_overlap_present && s.overlap.fraction > c.overlap_min_fraction) {
    out.speaker_overlap_present = true;
    notes.push(
      `sidecar overlap: ${(s.overlap.fraction * 100).toFixed(1)}% of frames carry two speakers at once (${s.overlap.seconds}s), above the ${(c.overlap_min_fraction * 100).toFixed(0)}% threshold`,
    );
  }

  // Name the noise, but only when the engine left the field blank or the
  // measurement is what put it there — an engine that heard a TV and said so is
  // better evidence about the SOURCE than an AudioSet tag.
  if (out.background_noise_present && (raisedByBak || out.background_noise_type.trim() === "")) {
    const named = nameNoise(s, c.yamnet_min_score);
    if (named && named.label !== out.background_noise_type) {
      notes.push(
        `sidecar noise type: YAMNet hears "${named.source}" (${named.score.toFixed(2)}) in the quiet moments between turns -> "${named.label}"`,
      );
      out.background_noise_type = named.label;
    }
  }

  return out;
}

const QUALITY_RANK: Record<AnalysisResult["audio_quality"], number> = {
  clear: 0,
  slightly_impaired: 1,
  severely_impaired: 2,
};

function bakSeverity(
  bak: number,
  c: Calibration["sidecar"],
): AnalysisResult["background_noise_severity"] {
  if (bak >= c.bak_present_max) return "none";
  if (bak >= c.bak_low_min) return "low";
  if (bak >= c.bak_medium_min) return "medium";
  return "high";
}

/** Highest-scoring quiet-region class that maps onto the prompt's vocabulary. */
function nameNoise(
  s: SidecarSignals,
  minScore: number,
): { label: string; source: string; score: number } | null {
  for (const cls of s.yamnet?.quiet ?? []) {
    const label = YAMNET_NOISE_TYPE[cls.label];
    if (label && cls.score >= minScore) return { label, source: cls.label, score: cls.score };
  }
  return null;
}

// ---------- confidence ----------
function scoreConfidence(x: {
  agreement: number;
  audioConfidence: number;
  textConfidence: number | null;
  quality: AnalysisResult["audio_quality"];
  unresolved: boolean;
}): number {
  const c = cal.confidence;
  let score =
    c.base +
    c.w_agree * x.agreement +
    c.w_llm * (Math.min(x.audioConfidence, 0.95) - 0.5) +
    (x.textConfidence !== null ? c.w_text * (x.textConfidence - 0.5) : 0);
  if (x.quality === "severely_impaired") score -= c.p_quality;
  if (x.unresolved) score -= c.p_conflict;
  return piecewise(c.curve, clamp01(score));
}

function piecewise(curve: [number, number][], x: number): number {
  if (x <= curve[0][0]) return curve[0][1];
  for (let i = 1; i < curve.length; i++) {
    if (x <= curve[i][0]) {
      const [x0, y0] = curve[i - 1],
        [x1, y1] = curve[i];
      return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return curve[curve.length - 1][1];
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

// ---------- degraded path ----------
function degradedPath(
  error: string,
  signals: AcousticSignals | null,
  text: EngineOutcome<TextVerdict>,
  useVote: boolean,
  notes: string[],
): FusionOutput {
  if (!useVote || !text.ok) return { ok: false, error: `both engines failed: ${error}` };
  notes.push("audio engine failed; text-vote-only path (acoustic fields undetermined)");
  return finalize(
    {
      emotional_tone: text.data.tone,
      emotional_intensity: text.data.intensity,
      background_noise_present: false,
      background_noise_type: "",
      background_noise_severity: "none",
      audio_quality: signals && signals.meanLogprob < -0.8 ? "slightly_impaired" : "clear",
      speaker_overlap_present: (signals?.interruptionCount ?? 0) >= 2,
      long_silence_present: (signals?.longestGapSec ?? 0) >= cal.silence_threshold_s,
      confidence: 0.3,
    },
    { agreement: 0, tiebreakUsed: false, wantTiebreak: false, notes },
  );
}

function finalize(
  draft: Record<string, unknown>,
  meta: { agreement: number; tiebreakUsed: boolean; wantTiebreak: boolean; notes: string[] },
): FusionOutput {
  const validated = validate(repair(draft));
  if (!validated.ok) return { ok: false, error: `post-fusion validation: ${validated.error}` };
  return {
    ok: true,
    result: validated.value,
    resultJson: toCanonicalJson(validated.value),
    ...meta,
  };
}
