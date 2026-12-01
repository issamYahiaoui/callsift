// Request schemas for every body and query the API accepts. Controllers read only
// validated values; a request that does not parse never reaches a service.
import { z } from "zod";

export const LoginBody = z.object({
  username: z.string().max(256),
  password: z.string().max(1024),
});

export const CreateBatchBody = z.object({
  manifest_name: z.string().max(512).nullish(),
  manifest_rows: z
    .array(z.object({ name: z.string(), result_json: z.string() }))
    .max(10_000)
    .default([]),
  files: z.array(z.object({ name: z.string().min(1), size: z.number().int().nonnegative() })),
  process_unmatched: z.boolean().default(true),
});

const csvList = z
  .string()
  .default("")
  .transform((s) => s.split(",").filter(Boolean));

const on = z
  .string()
  .optional()
  .transform((v) => v === "1");

export const AnalyzeQuery = z.object({
  name: z.string().max(512).default("clip.ogg"),
  no_tiebreak: on,
  exclude_notes: csvList,
  baseline: on,
  batch_engine: on,
});
