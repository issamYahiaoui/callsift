// Export formatting. CSV writing is delegated to papaparse (RFC 4180, quoting,
// and Excel formula-injection escaping are its job, not ours).
import Papa from "papaparse";
import type { FileWithResult } from "./ports";

/**
 * The scored artifact: EXACTLY `name,result_json`, the same name,result_json format as a labels.csv.
 * Failed files stay as rows with an empty result so every input is accounted for.
 * `escapeFormulae` is deliberately OFF here — downstream consumers parse these cells as JSON
 * and a defensive apostrophe would corrupt the contract.
 */
export function toCsv(files: FileWithResult[]): string {
  const rows = files.map((f) => ({
    name: f.name,
    result_json: f.result ? JSON.stringify(f.result) : "",
  }));
  return Papa.unparse(rows, { columns: ["name", "result_json"], newline: "\r\n" }) + "\r\n";
}

/** Operator-facing export: model-authored text here IS escaped against formula injection. */
export function toDiagnosticsCsv(files: FileWithResult[]): string {
  const rows = files.map((f) => ({
    name: f.name,
    status: f.status,
    error_stage: f.errorStage ?? "",
    error_message: f.errorMessage ?? "",
    duration_sec: f.durationSec ?? "",
    tiebreak_used: f.tiebreakUsed ? 1 : 0,
    total_ms: f.totalMs ?? "",
    cost_usd: f.costUsd?.toFixed(6) ?? "",
  }));
  return Papa.unparse(rows, { newline: "\r\n", escapeFormulae: true }) + "\r\n";
}

export function toResultsJson(files: FileWithResult[]) {
  return files.map((f) =>
    f.result
      ? { name: f.name, result: f.result }
      : {
          name: f.name,
          error: f.errorMessage ?? `status: ${f.status}`,
          error_stage: f.errorStage ?? undefined,
        },
  );
}
