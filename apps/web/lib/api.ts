// The one typed client for the CallSift API. Every request the dashboard makes goes
// through this module: components call the named functions below, never fetch().
// Wire shapes (snake_case envelopes) are translated to the domain types here, once.
import { z } from "zod";
import type {
  BatchRecord,
  BatchSummary,
  FileDiagnostics,
  FileEntry,
  FileWithResult,
  ManifestRow,
  UsageToday,
  ValidationReport,
} from "@callsift/core";

/** A non-2xx answer from the API, carrying the HTTP status for callers that branch on it. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The API's error envelope: `{ error: { code, message } }` (apps/api/src/http/http-errors.ts). */
const ErrorEnvelopeSchema = z.object({
  error: z.object({ code: z.string().optional(), message: z.string() }),
});

type RequestBody = Blob | ArrayBuffer | Record<string, unknown>;

// fetch wrapper: JSON in/out, error envelope -> thrown ApiError(message).
async function request(
  method: string,
  path: string,
  body?: RequestBody,
  { timeoutMs = 120000 }: { timeoutMs?: number } = {},
): Promise<unknown> {
  const init: RequestInit = { method };
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  } else if (body !== undefined) {
    init.body = body;
  }
  // API responses are per-session state; a cached body outlives its schema.
  // A stalled upload must fail rather than hang the queue forever.
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 204) return null;
  const ct = res.headers.get("content-type") ?? "";
  const data: unknown = ct.includes("json") ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const envelope = ErrorEnvelopeSchema.safeParse(data);
    const msg = envelope.success ? envelope.data.error.message : `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }
  return data;
}

// The API is same-origin and ships from the same commit as this bundle, so success
// bodies are typed rather than re-validated — except where the UI must refuse to
// continue on a malformed answer (createBatch), which goes through Zod.

// ---------- session ----------

/** Resolves when the session cookie is valid; rejects with ApiError(401) when it is not. */
export async function getMe(): Promise<void> {
  await request("GET", "/api/me");
}

export async function login(username: string, password: string): Promise<void> {
  await request("POST", "/api/login", { username, password });
}

export async function logout(): Promise<void> {
  await request("POST", "/api/logout");
}

// ---------- batches ----------

export async function listBatches(): Promise<BatchSummary[]> {
  return (await request("GET", "/api/batches")) as BatchSummary[];
}

/** `GET /api/batches/:id`, with the `usage_today` envelope key mapped to camelCase. */
export type BatchSnapshot = {
  batch: BatchRecord;
  files: FileWithResult[];
  usageToday: UsageToday;
};

type BatchDetailWire = { batch: BatchRecord; files: FileWithResult[]; usage_today: UsageToday };

export async function getBatch(id: string): Promise<BatchSnapshot> {
  const { batch, files, usage_today } = (await request(
    "GET",
    `/api/batches/${id}`,
  )) as BatchDetailWire;
  return { batch, files, usageToday: usage_today };
}

export async function deleteBatch(id: string): Promise<{ deletedFiles: number }> {
  return (await request("DELETE", `/api/batches/${id}`)) as { deletedFiles: number };
}

export async function getFileDiagnostics(batchId: string, name: string): Promise<FileDiagnostics> {
  return (await request(
    "GET",
    `/api/batches/${batchId}/files/${encodeURIComponent(name)}/detail`,
  )) as FileDiagnostics;
}

export type CreateBatchInput = {
  manifestName: string | null;
  manifestRows: ManifestRow[];
  files: FileEntry[];
  processUnmatched: boolean;
};

export type CreatedBatch = { batchId: string; validation: ValidationReport };

const ValidationReportSchema = z.object({
  accepted: z.array(z.string()),
  missing: z.array(z.string()),
  unmatched: z.array(z.string()),
  invalid_rows: z.array(z.object({ line: z.number(), name: z.string(), reason: z.string() })),
  warnings: z.array(z.object({ name: z.string(), reason: z.string() })),
}) satisfies z.ZodType<ValidationReport>;

// The API answers { batch_id, validation }; everything downstream reads batchId.
// A missing id must fail loudly here, not as a PUT to /api/batches/undefined/...
// ("No such batch" on every file).
const CreateBatchResponseSchema = z
  .object({
    batch_id: z.string({ error: "Server did not return a batch id" }).min(1, {
      error: "Server did not return a batch id",
    }),
    validation: ValidationReportSchema,
  })
  .transform(({ batch_id, validation }): CreatedBatch => ({ batchId: batch_id, validation }));

export async function createBatch(input: CreateBatchInput): Promise<CreatedBatch> {
  const res = await request("POST", "/api/batches", {
    manifest_name: input.manifestName,
    manifest_rows: input.manifestRows,
    files: input.files,
    process_unmatched: input.processUnmatched,
  });
  const parsed = CreateBatchResponseSchema.safeParse(res);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "Unexpected response from server");
  }
  return parsed.data;
}

export async function uploadFile(batchId: string, name: string, body: Blob): Promise<void> {
  await request("PUT", `/api/batches/${batchId}/files/${encodeURIComponent(name)}`, body);
}

export async function startBatch(batchId: string): Promise<{ workflowId: string }> {
  const { workflow_id } = (await request("POST", `/api/batches/${batchId}/start`)) as {
    workflow_id: string;
  };
  return { workflowId: workflow_id };
}

/** Download links (plain <a href download>, the browser fetches them with the session cookie). */
export const exportUrls = (batchId: string) => ({
  resultsCsv: `/api/batches/${batchId}/download.csv`,
  resultsJson: `/api/batches/${batchId}/download.json`,
  diagnosticsCsv: `/api/batches/${batchId}/diagnostics.csv`,
});
