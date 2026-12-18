// OpenTelemetry for the Worker. Off unless OTEL_EXPORTER_OTLP_ENDPOINT
// is set, which `make obs` does for the local `obs` compose profile: without it the
// plain handler runs, no tracer provider is registered, global fetch is not patched,
// and nothing is exported. With it, @pydantic/otel-cf-workers traces each request,
// its D1/R2/fetch calls and the GenAI spans from adapters/traced-engine.ts, and
// exports them over OTLP/HTTP to the collector. Batch Workflow steps get one trace
// each through `traceStep` below.
import { trace } from "@opentelemetry/api";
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

/** Which Workflow step a trace covers. */
export type StepIds = { workflow: string; step: string };

/** The root span name of a Workflow step's trace. */
export const stepSpanName = (step: string) => `workflow.step ${step}`;

/** What `traceStep` hands the step entry: the step's ids and its body. */
type StepController = ScheduledController & StepIds & { run: () => Promise<void> };

// The library instruments fetch, scheduled, queue and email entries but not
// Workflows. A step therefore runs through the `scheduled` entry, which registers
// the tracer, binds this invocation's config and flushes the exporter at the end;
// the root span it opens is renamed for the step and its trigger set to `other`.
const stepEntry = instrument<unknown, unknown, unknown>(
  {
    scheduled: async (controller) => {
      const { workflow, step, run } = controller as StepController;
      trace.getActiveSpan()?.updateName(stepSpanName(step)).setAttributes({
        "faas.trigger": "other",
        "callsift.workflow.name": workflow,
        "callsift.workflow.step": step,
      });
      await run();
    },
  },
  config,
);

/**
 * Runs one Workflow step as its own trace when telemetry is on, so a batch clip's
 * GenAI spans and logs land in a trace like the one `/api/analyze-one` gives.
 * Spans are exported before the step returns, because a Workflow can hibernate
 * between steps. Without an endpoint `fn` runs as is and nothing is exported.
 */
export async function traceStep<T>(env: unknown, ids: StepIds, fn: () => Promise<T>): Promise<T> {
  if (!tracesUrl(env)) return fn();
  const flushes: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void flushes.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
  let result: { value: T } | undefined;
  const controller: StepController = {
    cron: "",
    scheduledTime: Date.now(),
    noRetry: () => {},
    ...ids,
    run: async () => {
      result = { value: await fn() };
    },
  };
  try {
    await stepEntry.scheduled!(controller, env, ctx);
  } finally {
    await Promise.allSettled(flushes);
  }
  // `run` either set the result or threw, and a throw has left this function already.
  return result!.value;
}
