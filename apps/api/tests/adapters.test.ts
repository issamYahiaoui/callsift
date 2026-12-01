// Pure logic inside the adapters: response parsing and signal extraction. These
// run without touching a network — the vendor-shaped payloads are the fixtures.
import { describe, expect, it } from "vitest";
import { parseVerdict } from "../src/adapters/textvote";
import { extractSignals } from "../src/adapters/whisper";

describe("parseVerdict — normalizes three model response shapes", () => {
  const verdict = { tone: "frustrated", intensity: "high", confidence: 0.8 };

  it("accepts an already-parsed object", () => {
    expect(parseVerdict({ response: verdict })).toEqual(verdict);
  });

  it("accepts a JSON string response", () => {
    expect(parseVerdict({ response: JSON.stringify(verdict) })).toEqual(verdict);
  });

  it("accepts OpenAI-style choices", () => {
    expect(
      parseVerdict({ choices: [{ message: { content: `sure: ${JSON.stringify(verdict)}` } }] }),
    ).toEqual(verdict);
  });

  it("lower-cases tones the model capitalized", () => {
    expect(parseVerdict({ response: { ...verdict, tone: "UPSET" } })?.tone).toBe("upset");
  });

  it("defaults a bad intensity rather than failing the clip", () => {
    expect(parseVerdict({ response: { ...verdict, intensity: "extreme" } })?.intensity).toBe(
      "medium",
    );
  });

  it("rejects an unknown tone and prose without JSON", () => {
    expect(parseVerdict({ response: { ...verdict, tone: "angry" } })).toBeNull();
    expect(parseVerdict({ response: "I cannot answer that." })).toBeNull();
  });
});

describe("extractSignals — deterministic measurements from ASR segments", () => {
  const seg = (start: number, end: number, text = "hi", avg_logprob = -0.2) => ({
    start,
    end,
    text,
    avg_logprob,
    no_speech_prob: 0.1,
    compression_ratio: 1.2,
  });

  it("measures the longest gap between speech regions", () => {
    const s = extractSignals({
      text: "hello there",
      segments: [seg(0, 2), seg(14, 16)],
      transcription_info: { duration: 20, language: "en", language_probability: 0.99 },
    });
    expect(s.longestGapSec).toBe(12);
  });

  it("counts trailing silence as a gap", () => {
    const s = extractSignals({
      text: "hi",
      segments: [seg(0, 2)],
      transcription_info: { duration: 30 },
    });
    expect(s.longestGapSec).toBe(28);
  });

  it("counts near-adjacent segment starts as interruptions", () => {
    const s = extractSignals({
      text: "a b c",
      segments: [seg(0, 2), seg(2.05, 4), seg(4.02, 6)],
      transcription_info: { duration: 6 },
    });
    expect(s.interruptionCount).toBe(2);
  });

  it("averages segment logprob for the quality veto", () => {
    const s = extractSignals({
      text: "a b",
      segments: [seg(0, 1, "a", -0.1), seg(1, 2, "b", -0.3)],
      transcription_info: { duration: 2 },
    });
    expect(s.meanLogprob).toBeCloseTo(-0.2);
  });

  it("survives an empty transcription without throwing", () => {
    const s = extractSignals({});
    expect(s.wordCount).toBe(0);
    expect(s.durationSec).toBe(0);
    expect(s.meanLogprob).toBe(-10); // sentinel: nothing heard
  });
});
