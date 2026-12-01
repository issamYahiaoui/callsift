import { describe, expect, it } from "vitest";
import { repair, validate, toCanonicalJson, type AnalysisResult } from "../src/index";

const good: Record<string, unknown> = {
  emotional_tone: "neutral",
  emotional_intensity: "medium",
  background_noise_present: true,
  background_noise_type: "TV",
  background_noise_severity: "medium",
  audio_quality: "clear",
  speaker_overlap_present: true,
  long_silence_present: false,
  confidence: 0.82,
};

describe("validate", () => {
  it("accepts a fully valid result", () => {
    const v = validate(good);
    expect(v.ok).toBe(true);
  });

  it.each([
    ["emotional_tone", "angry"],
    ["emotional_intensity", "extreme"],
    ["background_noise_severity", "severe"],
    ["audio_quality", "bad"],
  ])("rejects bad enum %s=%s", (k, bad) => {
    const v = validate({ ...good, [k]: bad });
    expect(v.ok).toBe(false);
  });

  it("rejects non-boolean booleans and out-of-range confidence", () => {
    expect(validate({ ...good, speaker_overlap_present: "yes" }).ok).toBe(false);
    expect(validate({ ...good, confidence: 1.2 }).ok).toBe(false);
    expect(validate({ ...good, confidence: "high" }).ok).toBe(false);
  });
});

describe("repair", () => {
  it("clears type/severity when noise absent (type empty or 'none')", () => {
    const r = repair({ ...good, background_noise_present: false, background_noise_type: "None" });
    expect(r.background_noise_type).toBe("");
    expect(r.background_noise_severity).toBe("none");
  });

  it("a concretely named type outweighs present=false (affirmative evidence wins)", () => {
    const r = repair({ ...good, background_noise_present: false, background_noise_type: "TV" });
    expect(r.background_noise_present).toBe(true);
    expect(r.background_noise_type).toBe("TV");
  });

  it("bumps severity none->low when noise present", () => {
    const r = repair({ ...good, background_noise_severity: "none" });
    expect(r.background_noise_severity).toBe("low");
  });

  it.each(["None", "NONE", "n/a", "null", "no noise"])('normalizes "%s" to an empty type', (v) => {
    const r = repair({ ...good, background_noise_present: false, background_noise_type: v });
    expect(r.background_noise_type).toBe("");
  });

  it("infers presence from a non-empty type", () => {
    const r = repair({ ...good, background_noise_present: false, background_noise_type: "static" });
    expect(r.background_noise_present).toBe(true);
    expect(r.background_noise_severity).not.toBe("none");
  });

  it("names unidentified noise when present with empty type", () => {
    const r = repair({ ...good, background_noise_type: "" });
    expect(r.background_noise_type).toBe("unidentified noise");
  });

  it("lifts low intensity for upset/distressed", () => {
    const r = repair({ ...good, emotional_tone: "upset", emotional_intensity: "low" });
    expect(r.emotional_intensity).toBe("medium");
  });

  it("clamps confidence into [0.05, 0.98]", () => {
    expect(repair({ ...good, confidence: 1.5 }).confidence).toBe(0.98);
    expect(repair({ ...good, confidence: 0 }).confidence).toBe(0.05);
  });
});

describe("toCanonicalJson", () => {
  it("emits exactly the 9 fields in the labels.csv key order (name,result_json format)", () => {
    const v = validate(good);
    if (!v.ok) throw new Error("fixture invalid");
    const parsed = JSON.parse(toCanonicalJson(v.value)) as AnalysisResult;
    expect(Object.keys(parsed)).toEqual([
      "emotional_tone",
      "emotional_intensity",
      "background_noise_present",
      "background_noise_type",
      "background_noise_severity",
      "audio_quality",
      "speaker_overlap_present",
      "long_silence_present",
      "confidence",
    ]);
  });
});
