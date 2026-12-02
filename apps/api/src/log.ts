// Structured JSON logs (STANDARDS 4.7). Each line carries the active trace and
// span ids, so a log line in Grafana links to its trace. Without telemetry the
// ids are absent and the line is otherwise the same.
import { trace } from "@opentelemetry/api";

export type LogLevel = "debug" | "info" | "warn" | "error";

export function logLine(
  level: LogLevel,
  msg: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  const ctx = trace.getActiveSpan()?.spanContext();
  return {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(ctx ? { trace_id: ctx.traceId, span_id: ctx.spanId } : {}),
    ...fields,
  };
}

export function log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  const line = JSON.stringify(logLine(level, msg, fields));
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/** An error as log fields: the name and message, never the stack's local values. */
export const errorFields = (e: unknown) =>
  e instanceof Error ? { error: e.name, error_message: e.message } : { error: String(e) };
