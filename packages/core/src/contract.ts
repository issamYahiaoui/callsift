// The 9-field output contract, defined ONCE as a Zod schema. Everything else is
// derived from it: the TypeScript type, the runtime validator, and the JSON Schema
// the audio engine is constrained to. One edit here propagates everywhere.
import { z } from "zod";

export const TONES = ["neutral", "satisfied", "frustrated", "upset", "distressed"] as const;
export const INTENSITIES = ["low", "medium", "high"] as const;
export const SEVERITIES = ["none", "low", "medium", "high"] as const;
export const QUALITIES = ["clear", "slightly_impaired", "severely_impaired"] as const;

/** Key order matters: it is the key order of the labels.csv (name,result_json) interchange format. */
export const AnalysisResultSchema = z
  .object({
    emotional_tone: z.enum(TONES),
    emotional_intensity: z.enum(INTENSITIES),
    background_noise_present: z.boolean(),
    background_noise_type: z.string(),
    background_noise_severity: z.enum(SEVERITIES),
    audio_quality: z.enum(QUALITIES),
    speaker_overlap_present: z.boolean(),
    long_silence_present: z.boolean(),
    confidence: z.number().min(0).max(1),
  })
  .strict();

export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;
export type Tone = AnalysisResult["emotional_tone"];

/** The audio engine also returns reasoning scaffolding, stripped before output. */
export const AudioVerdictSchema = AnalysisResultSchema.extend({
  background_sounds_heard: z
    .string()
    .describe("Every distinct non-speech sound audible behind the speech, or 'none'"),
  customer_evidence: z
    .string()
    .describe("The customer's most emotionally revealing words or delivery, max 20 words"),
  secondary_tone: z.enum([...TONES, "none"]).describe("The next most plausible tone, or 'none'"),
  language: z.string().describe("Primary language(s) the customer speaks"),
});
export type AudioVerdict = z.infer<typeof AudioVerdictSchema>;

/** What a transcript-only engine can honestly judge. */
export const TextVerdictSchema = z.object({
  tone: z.enum(TONES),
  intensity: z.enum(INTENSITIES).catch("medium"),
  confidence: z.coerce.number().min(0).max(1).catch(0.5),
});
export type TextVerdict = z.infer<typeof TextVerdictSchema>;

export function validate(input: unknown) {
  const parsed = AnalysisResultSchema.safeParse(input);
  return parsed.success
    ? { ok: true as const, value: parsed.data }
    : {
        ok: false as const,
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      };
}

/**
 * Label-consistency repairs applied before validation.
 * Order matters: normalize the type string and let a concrete type imply presence
 * BEFORE the absence rule clears the fields — the reverse erases its own evidence.
 */
export function repair(input: Record<string, unknown>): Record<string, unknown> {
  const out = { ...input };

  if (typeof out.background_noise_type === "string") {
    const t = out.background_noise_type.trim();
    out.background_noise_type = /^(none|n\/a|null|no noise)$/i.test(t) ? "" : t;
  }
  if (out.background_noise_type !== "" && out.background_noise_present === false) {
    out.background_noise_present = true;
  }
  if (out.background_noise_present === false) {
    out.background_noise_type = "";
    out.background_noise_severity = "none";
  }
  if (out.background_noise_present === true) {
    if (out.background_noise_severity === "none") out.background_noise_severity = "low";
    if (out.background_noise_type === "") out.background_noise_type = "unidentified noise";
  }
  // Strong negative emotion is never "low" intensity.
  if (
    (out.emotional_tone === "upset" || out.emotional_tone === "distressed") &&
    out.emotional_intensity === "low"
  ) {
    out.emotional_intensity = "medium";
  }
  if (typeof out.confidence === "number") {
    out.confidence = Math.round(Math.max(0.05, Math.min(0.98, out.confidence)) * 100) / 100;
  }
  return out;
}

/** Canonical serialization: exactly the 9 contract fields, in schema key order. */
export function toCanonicalJson(r: AnalysisResult): string {
  const ordered = Object.fromEntries(
    Object.keys(AnalysisResultSchema.shape).map((k) => [k, r[k as keyof AnalysisResult]]),
  );
  return JSON.stringify(ordered);
}
