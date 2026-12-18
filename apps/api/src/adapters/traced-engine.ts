// Tracing decorator for any engine port. The engines call their providers with
// plain fetch or the Workers AI binding, so no SDK emits GenAI spans for them;
// this adapter writes one span per model call following the OpenTelemetry GenAI
// semantic conventions pinned in docs/adr/0006-opentelemetry-genai-v0.1.0.md.
// Prompts, audio and completions are never recorded: only model, usage and outcome.
// Without a registered tracer provider (telemetry off) every call here is a no-op.
import { SpanKind, SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import type {
  AnalysisEngine,
  AudioBatchJobs,
  AudioVerdict,
  EngineInput,
  EngineOutcome,
} from "@callsift/core";

export const TRACER_NAME = "callsift";

/** What the span describes; fixed per engine at composition time. */
export type ModelCall = {
  /** `chat` for LLM calls, `transcribe` for speech-to-text (a custom value). */
  operation: "chat" | "transcribe";
  /** `gcp.gemini` for the AI Studio endpoint; custom values otherwise. */
  provider: string;
  model: string;
  temperature?: number;
  /** Host of the provider endpoint, when the call leaves the Worker over HTTP. */
  serverAddress?: string;
};

export class TracedEngine<T> implements AnalysisEngine<T> {
  constructor(
    private readonly inner: AnalysisEngine<T>,
    private readonly call: ModelCall,
  ) {}

  run(input: EngineInput): Promise<EngineOutcome<T>> {
    const { operation, model } = this.call;
    return trace
      .getTracer(TRACER_NAME)
      .startActiveSpan(
        `${operation} ${model}`,
        { kind: SpanKind.CLIENT, attributes: requestAttributes(this.call) },
        async (span) => {
          try {
            const outcome = await this.inner.run(input);
            span.setAttributes(outcomeAttributes(outcome));
            if (!outcome.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: outcome.error });
            return outcome;
          } catch (e) {
            // The port contract says engines never throw; record it if one does.
            span.setAttribute("error.type", e instanceof Error ? e.name : "unknown");
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw e;
          } finally {
            span.end();
          }
        },
      );
  }
}

/**
 * Tracing decorator for the provider batch job port. The provider runs the model
 * calls inside one job and reports no per-request timing, so each collected
 * verdict becomes one span, written when its result is read, with the same
 * request, usage and cost attributes as a sync call. `callsift.batch_job` marks
 * it, so latency metrics can leave out these zero-length spans.
 */
export class TracedBatchJobs implements AudioBatchJobs {
  constructor(
    private readonly inner: AudioBatchJobs,
    private readonly call: ModelCall,
  ) {}

  stage(input: { bytes: Uint8Array; mimeType: string }) {
    return this.inner.stage(input);
  }

  submit(...args: Parameters<AudioBatchJobs["submit"]>) {
    return this.inner.submit(...args);
  }

  status(job: string) {
    return this.inner.status(job);
  }

  cancel(job: string) {
    return this.inner.cancel(job);
  }

  async results(job: string, keys: string[]): Promise<Record<string, EngineOutcome<AudioVerdict>>> {
    const outcomes = await this.inner.results(job, keys);
    const tracer = trace.getTracer(TRACER_NAME);
    for (const outcome of Object.values(outcomes)) {
      const span = tracer.startSpan(`${this.call.operation} ${this.call.model}`, {
        kind: SpanKind.CLIENT,
        attributes: { ...requestAttributes(this.call), "callsift.batch_job": true },
      });
      span.setAttributes(outcomeAttributes(outcome));
      if (!outcome.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: outcome.error });
      span.end();
    }
    return outcomes;
  }
}

export function requestAttributes(call: ModelCall): Attributes {
  return {
    "gen_ai.operation.name": call.operation,
    "gen_ai.provider.name": call.provider,
    "gen_ai.request.model": call.model,
    "gen_ai.output.type": "json",
    ...(call.temperature !== undefined ? { "gen_ai.request.temperature": call.temperature } : {}),
    ...(call.serverAddress ? { "server.address": call.serverAddress } : {}),
  };
}

export function outcomeAttributes<T>(outcome: EngineOutcome<T>): Attributes {
  const attrs: Attributes = { "callsift.cost_usd": outcome.costUsd };
  if (!outcome.ok) {
    // Low-cardinality error type: the engine prefix up to the first space or colon.
    attrs["error.type"] = outcome.error.split(/[\s:]/, 1)[0] || "engine_error";
    return attrs;
  }
  const u = outcome.usage;
  if (!u) return attrs;
  attrs["gen_ai.usage.input_tokens"] = u.inputTokens;
  attrs["gen_ai.usage.output_tokens"] = u.outputTokens;
  if (u.audioInputTokens) attrs["gen_ai.usage.audio.input_tokens"] = u.audioInputTokens;
  if (u.reasoningOutputTokens) {
    attrs["gen_ai.usage.reasoning.output_tokens"] = u.reasoningOutputTokens;
  }
  return attrs;
}
