// The GenAI span decorator, against an in-memory exporter: span name, the
// semantic-convention attributes, usage, and error status. No network.
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AnalysisEngine, EngineOutcome } from "@callsift/core";
import { TracedBatchJobs, TracedEngine } from "../src/adapters/traced-engine";
import { FakeAudioBatchJobs } from "../src/adapters/fake";
import { logLine } from "../src/log";
import { tracesUrl } from "../src/telemetry";
import { tokenUsage } from "../src/adapters/gemini";
import { parseUsage } from "../src/adapters/textvote";

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
});
afterEach(() => exporter.reset());

const engine = <T>(outcome: EngineOutcome<T>): AnalysisEngine<T> => ({
  run: async () => outcome,
});
const input = { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/ogg" };

describe("TracedEngine", () => {
  it("writes one `chat {model}` client span with request and usage attributes", async () => {
    const traced = new TracedEngine(
      engine({
        ok: true,
        data: "x",
        ms: 5,
        costUsd: 0.002,
        usage: { inputTokens: 900, outputTokens: 40, audioInputTokens: 750 },
      }),
      {
        operation: "chat",
        provider: "gcp.gemini",
        model: "gemini-3.1-flash-lite",
        temperature: 0.4,
        serverAddress: "generativelanguage.googleapis.com",
      },
    );
    const out = await traced.run(input);
    expect(out.ok).toBe(true);

    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe("chat gemini-3.1-flash-lite");
    expect(span?.kind).toBe(SpanKind.CLIENT);
    expect(span?.attributes).toEqual({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "gcp.gemini",
      "gen_ai.request.model": "gemini-3.1-flash-lite",
      "gen_ai.request.temperature": 0.4,
      "gen_ai.output.type": "json",
      "server.address": "generativelanguage.googleapis.com",
      "gen_ai.usage.input_tokens": 900,
      "gen_ai.usage.output_tokens": 40,
      "gen_ai.usage.audio.input_tokens": 750,
      "callsift.cost_usd": 0.002,
    });
    expect(span?.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it("marks a failed outcome as an error with a low-cardinality error.type", async () => {
    const traced = new TracedEngine(
      engine({ ok: false, error: "gemini 429: quota exceeded for project", ms: 3, costUsd: 0 }),
      { operation: "chat", provider: "gcp.gemini", model: "m" },
    );
    const out = await traced.run(input);
    expect(out.ok).toBe(false);
    const [span] = exporter.getFinishedSpans();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes["error.type"]).toBe("gemini");
    expect(span?.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
  });

  it("never records the input bytes, transcript or verdict", async () => {
    const traced = new TracedEngine(
      engine({ ok: true, data: "secret verdict", ms: 1, costUsd: 0 }),
      {
        operation: "transcribe",
        provider: "cloudflare.workers_ai",
        model: "@cf/openai/whisper-large-v3-turbo",
      },
    );
    await traced.run({ ...input, transcript: "private words" });
    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe("transcribe @cf/openai/whisper-large-v3-turbo");
    const recorded = JSON.stringify(span?.attributes);
    expect(recorded).not.toContain("private words");
    expect(recorded).not.toContain("secret verdict");
  });
});

describe("TracedBatchJobs", () => {
  it("writes one span per collected verdict, marked as a batch job, and fails unknown keys", async () => {
    const jobs = new TracedBatchJobs(new FakeAudioBatchJobs(), {
      operation: "chat",
      provider: "gcp.gemini",
      model: "gemini-3.1-flash-lite",
    });
    const ref = await jobs.stage(input);
    if (!ref.ok) throw new Error(ref.error);
    const job = await jobs.submit([{ key: "a", ref: ref.value, mimeType: "audio/ogg" }]);
    if (!job.ok) throw new Error(job.error);
    expect(exporter.getFinishedSpans()).toHaveLength(0);

    const out = await jobs.results(job.value, ["a", "missing"]);
    expect(out.a?.ok).toBe(true);
    expect(out.missing?.ok).toBe(false);

    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual([
      "chat gemini-3.1-flash-lite",
      "chat gemini-3.1-flash-lite",
    ]);
    const [ok, failed] = spans;
    expect(ok?.kind).toBe(SpanKind.CLIENT);
    expect(ok?.attributes).toMatchObject({
      "gen_ai.provider.name": "gcp.gemini",
      "callsift.batch_job": true,
      "callsift.cost_usd": 0,
    });
    expect(ok?.attributes["gen_ai.usage.input_tokens"]).toBeGreaterThan(0);
    expect(failed?.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed?.attributes["error.type"]).toBe("fake");
  });
});

describe("token usage from the providers", () => {
  it("counts Gemini reasoning tokens as output", () => {
    expect(
      tokenUsage({ promptTokenCount: 1000, candidatesTokenCount: 50, thoughtsTokenCount: 20 }, 800),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 70,
      audioInputTokens: 800,
      reasoningOutputTokens: 20,
    });
  });

  it("reads Workers AI usage when present and skips it when absent", () => {
    expect(
      parseUsage({ response: "{}", usage: { prompt_tokens: 600, completion_tokens: 60 } }),
    ).toEqual({ inputTokens: 600, outputTokens: 60 });
    expect(parseUsage({ response: "{}" })).toBeUndefined();
  });
});

describe("telemetry switch and logs", () => {
  it("is off unless OTEL_EXPORTER_OTLP_ENDPOINT is a URL", () => {
    expect(tracesUrl({})).toBeNull();
    expect(tracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "" })).toBeNull();
    expect(tracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "not a url" })).toBeNull();
    expect(tracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-lgtm:4318/" })).toBe(
      "http://otel-lgtm:4318/v1/traces",
    );
  });

  it("writes JSON log lines without trace ids outside a span", () => {
    const line = logLine("info", "hello", { ok: true });
    expect(line).toMatchObject({ level: "info", msg: "hello", ok: true });
    expect(line).not.toHaveProperty("trace_id");
  });
});
