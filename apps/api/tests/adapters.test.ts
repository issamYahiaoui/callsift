// Pure logic inside the adapters: response parsing and signal extraction. These
// run without touching a network — the vendor-shaped payloads are the fixtures.
import { describe, expect, it } from "vitest";
import { parseVerdict } from "../src/adapters/textvote";
import { extractSignals } from "../src/adapters/whisper";
import { ContainerSidecarEngine } from "../src/adapters/sidecar";
import { FakeAcousticEngine, FakeAudioEngine, FakeTextEngine } from "../src/adapters/fake";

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

describe("ContainerSidecarEngine — validates the container response", () => {
  const signals = {
    schema: 1,
    decode: {
      durationSec: 2,
      sampleRate: 16000,
      samples: 32000,
      sourceSampleRate: 48000,
      sourceChannels: 1,
      sourceCodec: "opus",
      sourceFormat: "ogg",
    },
    truncated: false,
    dnsmos: null,
    yamnet: null,
    overlap: null,
    ser: null,
    cpuMs: 1000,
    wallMs: 1200,
  };
  const ns = (body: unknown) =>
    ({
      idFromName: () => "id",
      get: () => ({ fetch: async () => new Response(JSON.stringify(body)) }),
    }) as unknown as DurableObjectNamespace;

  it("accepts a well-formed response and prices its CPU time", async () => {
    const out = await new ContainerSidecarEngine(ns(signals), 1, 1000).run({
      bytes: new Uint8Array([1]),
      mimeType: "audio/ogg",
    });
    expect(out.ok).toBe(true);
    expect(out.costUsd).toBeCloseTo(0.00002);
  });

  it("degrades to a failed outcome when the response does not match the schema", async () => {
    const out = await new ContainerSidecarEngine(ns({ ...signals, cpuMs: "x" }), 1, 1000).run({
      bytes: new Uint8Array([1]),
      mimeType: "audio/ogg",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatch(/cpuMs/);
  });
});

describe("fake engines — deterministic stand-ins for every provider", () => {
  it("return the same verdict for the same bytes and agree with each other", async () => {
    const bytes = new Uint8Array([7, 7, 7, 1, 2, 3]);
    const a = await new FakeAudioEngine().run({ bytes, mimeType: "audio/ogg" });
    const b = await new FakeAudioEngine().run({ bytes, mimeType: "audio/ogg" });
    expect(a).toMatchObject({ ok: true, costUsd: 0 });
    if (!a.ok || !b.ok) throw new Error("fake failed");
    expect(a.data).toEqual(b.data);

    const asr = await new FakeAcousticEngine().run({ bytes, mimeType: "audio/ogg" });
    if (!asr.ok) throw new Error("fake failed");
    const vote = await new FakeTextEngine().run({
      bytes,
      mimeType: "audio/ogg",
      transcript: asr.data.transcript,
    });
    expect(vote.ok && vote.data.tone).toBe(a.data.emotional_tone);
  });

  it("report the same token usage for the same input, so dashboards have data", async () => {
    const bytes = new Uint8Array(20_000); // ~10 s of phone-grade Opus
    const audio = await new FakeAudioEngine().run({ bytes, mimeType: "audio/ogg" });
    const again = await new FakeAudioEngine().run({ bytes, mimeType: "audio/ogg" });
    if (!audio.ok || !again.ok) throw new Error("fake failed");
    expect(audio.usage).toEqual({ inputTokens: 250, outputTokens: 120, audioInputTokens: 250 });
    expect(again.usage).toEqual(audio.usage);

    const asr = await new FakeAcousticEngine().run({ bytes, mimeType: "audio/ogg" });
    if (!asr.ok) throw new Error("fake failed");
    expect(asr.usage).toMatchObject({ inputTokens: 250, audioInputTokens: 250 });
    expect(asr.usage?.outputTokens).toBe(asr.data.transcript.split(" ").length);

    const vote = await new FakeTextEngine().run({
      bytes,
      mimeType: "audio/ogg",
      transcript: asr.data.transcript,
    });
    if (!vote.ok) throw new Error("fake failed");
    expect(vote.usage).toEqual({ inputTokens: asr.usage?.outputTokens, outputTokens: 20 });
    expect(vote.costUsd).toBe(0);
  });

  it("wait the configured delay, so benchmarks can subtract it", async () => {
    const out = await new FakeTextEngine(25).run({ bytes: new Uint8Array(), mimeType: "" });
    expect(out.ms).toBeGreaterThanOrEqual(20);
  });
});
