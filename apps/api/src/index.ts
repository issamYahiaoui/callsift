// Worker entry: the HTTP app plus the classes wrangler binds by name.
import app from "./app";
import type { Env } from "./container";
import { withTelemetry } from "./telemetry";

export { BatchWorkflow } from "./workflow";
// The container-backed Durable Object. Exported unconditionally because wrangler
// resolves the class at deploy time; whether it is ever INSTANTIATED is decided
// by the ACOUSTIC_SIDECAR flag in the composition root.
export { AcousticSidecar } from "./sidecar.do";

// Telemetry is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (src/telemetry.ts).
export default withTelemetry<Env>({ fetch: (req, env, ctx) => app.fetch(req, env, ctx) });
