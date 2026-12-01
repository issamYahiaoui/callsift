import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { geminiResponseSchema } from "../src/adapters/gemini-schema";
import { AudioVerdictSchema, TONES } from "@callsift/core";

// The generated schema is what constrains the model, so drift here is silent
// accuracy loss — these tests are the guard against it.
const schema = geminiResponseSchema(AudioVerdictSchema, [
  "background_sounds_heard",
  "customer_evidence",
]);

describe("geminiResponseSchema", () => {
  it("emits an OBJECT with every contract field", () => {
    expect(schema.type).toBe("OBJECT");
    // Exact, not arrayContaining: a field ADDED to the generated schema is precisely
    // the drift this test exists to catch, and a superset assertion would miss it.
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "audio_quality",
      "background_noise_present",
      "background_noise_severity",
      "background_noise_type",
      "background_sounds_heard",
      "confidence",
      "customer_evidence",
      "emotional_intensity",
      "emotional_tone",
      "language",
      "long_silence_present",
      "secondary_tone",
      "speaker_overlap_present",
    ]);
  });

  it("carries the tone enum verbatim from the Zod contract", () => {
    expect(schema.properties?.emotional_tone.enum).toEqual([...TONES]);
    expect(schema.properties?.secondary_tone.enum).toEqual([...TONES, "none"]);
  });

  it("maps primitive types to Gemini's vocabulary", () => {
    expect(schema.properties?.background_noise_present.type).toBe("BOOLEAN");
    expect(schema.properties?.confidence.type).toBe("NUMBER");
    expect(schema.properties?.background_noise_type.type).toBe("STRING");
  });

  it("answers scratchpad fields first so they inform the classification", () => {
    expect(schema.propertyOrdering?.slice(0, 2)).toEqual([
      "background_sounds_heard",
      "customer_evidence",
    ]);
  });

  it("requires every field (the model may not omit one)", () => {
    expect(new Set(schema.required)).toEqual(new Set(Object.keys(schema.properties ?? {})));
  });

  it("keeps field descriptions as model guidance", () => {
    expect(schema.properties?.background_sounds_heard.description).toMatch(/non-speech/);
  });
});

// Reasoning tokens bill at the OUTPUT rate and scale with clip length: leaving
// them on measured $0.006-0.010/audio-min against a $0.003 ceiling. The request
// config is therefore a cost invariant, not a preference.
describe("cost invariants in the shipped request config", () => {
  it("hard-disables reasoning (thinkingBudget: 0, not a 'level' hint)", () => {
    const src = readFileSync("src/adapters/gemini.ts", "utf8");
    expect(src).toMatch(/thinkingConfig:\s*\{\s*thinkingBudget:\s*0\s*\}/);
    expect(src).not.toMatch(/thinkingLevel/);
  });

  it("prices every model it can select", () => {
    const src = readFileSync("src/adapters/gemini.ts", "utf8");
    const models = [...src.matchAll(/MODEL_(?:PRIMARY|TIEBREAK) = "([^"]+)"/g)].map((m) => m[1]);
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(src).toMatch(new RegExp(`"${m}":\\s*\\{ audioIn:`));
  });
});
