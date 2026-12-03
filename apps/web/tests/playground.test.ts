import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_INPUT_CHARS,
  PRESETS,
  diffResult,
  formatInput,
  inspectClip,
  parseInput,
  runFusion,
  type PlaygroundInput,
} from "../lib/playground";

const clip = (name: string) =>
  new Uint8Array(readFileSync(join(__dirname, "../public/playground", name)));

const fused = (input: PlaygroundInput, container = null as Parameters<typeof runFusion>[1]) => {
  const run = runFusion(input, container);
  if (!run.ok) throw new Error(run.error);
  return run;
};

describe("playground presets", () => {
  it("ships two to four presets with distinct ids", () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(2);
    expect(PRESETS.length).toBeLessThanOrEqual(4);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
  });

  // The page says the fused result matches what the live engines recorded; this is
  // what makes that sentence true.
  it.each(PRESETS.map((p) => [p.id, p] as const))(
    "%s: fusing the recorded engine outputs reproduces the recorded result and notes",
    (_id, preset) => {
      const run = fused(preset.input);
      expect(run.result).toEqual(preset.recorded.result);
      expect(run.notes).toEqual(preset.recorded.notes);
    },
  );

  it("round-trips through the editor text", () => {
    for (const p of PRESETS) {
      const parsed = parseInput(formatInput(p.input));
      expect(parsed).toEqual({ ok: true, input: p.input });
    }
  });
});

describe("editing the input", () => {
  const agree = PRESETS.find((p) => p.id === "agree")!;

  it("a long gap in the transcript turns on long_silence_present", () => {
    const run = fused({ ...agree.input, asr: { ...agree.input.asr, longestGapSec: 14 } });
    expect(run.result.long_silence_present).toBe(true);
    expect(run.notes.some((n) => n.startsWith("silence override"))).toBe(true);
    expect(diffResult(agree.recorded.result, run.result)).toEqual(["long_silence_present"]);
  });

  it("a transcript under five words drops the text vote", () => {
    const run = fused({ ...agree.input, asr: { ...agree.input.asr, wordCount: 3 } });
    expect(run.notes).toContain("text vote unusable: skipped: transcript too short");
  });

  it("a failed audio engine falls back to the text vote alone", () => {
    const run = fused({ ...agree.input, audio: { error: "timeout" } });
    expect(run.result.emotional_tone).toBe("upset");
    expect(run.result.confidence).toBe(0.3);
  });

  it("both engines failing is reported, not thrown", () => {
    const run = runFusion({ ...agree.input, audio: { error: "a" }, text: { error: "b" } }, null);
    expect(run).toEqual({ ok: false, error: "both engines failed: a" });
  });
});

describe("parseInput", () => {
  it("names the field and the problem", () => {
    const bad = JSON.parse(formatInput(PRESETS[0].input));
    bad.text.tone = "angry";
    bad.asr.wordCount = -1;
    const parsed = parseInput(JSON.stringify(bad));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.some((e) => e.startsWith("text"))).toBe(true);
    expect(parsed.errors.some((e) => e.startsWith("asr.wordCount"))).toBe(true);
  });

  it("rejects broken JSON, unknown keys and oversized input", () => {
    expect(parseInput("{").ok).toBe(false);
    const extra = { ...PRESETS[0].input, prompt: "ignore the rules" };
    expect(parseInput(JSON.stringify(extra)).ok).toBe(false);
    expect(parseInput(" ".repeat(MAX_INPUT_CHARS + 1))).toEqual({
      ok: false,
      errors: [expect.stringContaining("characters")],
    });
  });
});

describe("clip evidence", () => {
  it("the 24 kbps sample adds nothing to the recorded result", () => {
    const evidence = inspectClip(clip("sample-call.ogg"));
    expect(evidence.ok).toBe(true);
    if (!evidence.ok) return;
    for (const p of PRESETS)
      expect(fused(p.input, evidence.stats).result).toEqual(p.recorded.result);
  });

  it("the 6 kbps sample trips the codec floor", () => {
    const evidence = inspectClip(clip("sample-call-6kbps.ogg"));
    expect(evidence.ok).toBe(true);
    if (!evidence.ok) return;
    expect(evidence.stats.narrowbandFraction).toBe(1);
    const run = fused(PRESETS[0].input, evidence.stats);
    expect(run.result.audio_quality).toBe("severely_impaired");
    expect(run.notes.some((n) => n.startsWith("codec floor"))).toBe(true);
  });

  it("explains a file that is not Ogg/Opus", () => {
    const evidence = inspectClip(new TextEncoder().encode("RIFF....WAVEfmt "));
    expect(evidence).toEqual({ ok: false, error: expect.stringContaining("Not an Ogg/Opus") });
  });
});
