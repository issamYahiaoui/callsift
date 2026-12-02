// OpenTelemetry for the Worker (STANDARDS 4.7). Off unless OTEL_EXPORTER_OTLP_ENDPOINT
// is set, which `make obs` does for the local `obs` compose profile: without it the
// plain handler runs, no tracer provider is registered, global fetch is not patched,
// and nothing is exported. With it, @pydantic/otel-cf-workers traces each request,
// its D1/R2/fetch calls and the GenAI spans from adapters/traced-engine.ts, and
// exports them over OTLP/HTTP to the collector.
import { instrument, type ResolveConfigFn } from "@pydantic/otel-cf-workers";
import { z } from "zod";

export const SERVICE_NAME = "callsift-api";

const TelemetryEnv = z.object({
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional().catch(undefined),
  OTEL_SERVICE_VERSION: z.string().min(1).optional().catch(undefined),
});

/** The OTLP/HTTP traces URL, or null when telemetry is off. */
export function tracesUrl(env: unknown): string | null {
  const endpoint = TelemetryEnv.parse(env ?? {}).OTEL_EXPORTER_OTLP_ENDPOINT;
  return endpoint ? `${endpoint.replace(/\/+$/, "")}/v1/traces` : null;
}

const config: ResolveConfigFn = (env) => {
  const parsed = TelemetryEnv.parse(env ?? {});
  return {
    exporter: { url: tracesUrl(env) ?? "" },
    service: {
      name: SERVICE_NAME,
      ...(parsed.OTEL_SERVICE_VERSION ? { version: parsed.OTEL_SERVICE_VERSION } : {}),
    },
    // Outbound calls go to Gemini and the sidecar; neither needs our trace context.
    fetch: { includeTraceContext: false },
    // The Worker never uses the Cache API, so there is nothing there to trace.
    instrumentation: { instrumentGlobalCache: false },
  };
};

type FetchHandler<E> = {
  fetch: (request: Request, env: E, ctx: ExecutionContext) => Response | Promise<Response>;
};

/** Route each request to the instrumented handler only when an endpoint is set. */
export function withTelemetry<E>(handler: FetchHandler<E>): ExportedHandler<E> {
  const fetch: ExportedHandlerFetchHandler<E> = (req, env, ctx) =>
    handler.fetch(req as unknown as Request, env, ctx);
  const plain: ExportedHandler<E> = { fetch };
  // instrument() rewrites the handler it is given, so it gets its own object.
  const traced = instrument<E, unknown, unknown>({ fetch }, config);
  return {
    fetch: (req, env, ctx) => (tracesUrl(env) ? traced : plain).fetch!(req, env, ctx),
  };
}
