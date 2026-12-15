// Environment config, validated once per request with Zod. Absent secrets must
// never degrade into a comparable value: parsing fails closed with the fix.
import { z } from "zod";

const secret = (key: string) =>
  z
    .string({ error: `Missing required secret: ${key}. Set it with: wrangler secret put ${key}` })
    .min(1, `Missing required secret: ${key}. Set it with: wrangler secret put ${key}`);

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

const minutes = (fallback: number) => z.coerce.number().positive().catch(fallback);

export const ConfigSchema = z.object({
  /** "fake" runs the deterministic engines: no provider calls, no spend (demo, CI). */
  ENGINE_MODE: z.enum(["live", "fake"]).default("live"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_BASE_URL: z.url().default("https://generativelanguage.googleapis.com"),
  AUTH_USERNAME: secret("AUTH_USERNAME"),
  AUTH_PASSWORD: secret("AUTH_PASSWORD"),
  SESSION_SECRET: secret("SESSION_SECRET"),
  PROCESSING_ENABLED: flag,
  /** On by default: one Gemini Batch API job per dashboard batch (half rates). */
  BATCH_ENGINE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  /**
   * Where the acoustic sidecar runs: "false" nowhere, "batch" on dashboard batches
   * only (the Workflow path), "true" on every path including /api/analyze-one.
   */
  ACOUSTIC_SIDECAR: z.enum(["false", "batch", "true"]).default("false"),
  SIDECAR_SER: flag,
  DAILY_BUDGET_MIN: minutes(500),
  TOTAL_BUDGET_MIN: minutes(2000),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Which analysis paths get the acoustic sidecar. */
export function sidecarScope(config: Pick<Config, "ACOUSTIC_SIDECAR">): {
  interactive: boolean;
  batch: boolean;
} {
  const on = config.ACOUSTIC_SIDECAR;
  return { interactive: on === "true", batch: on !== "false" };
}

const LiveSecrets = z.object({ GEMINI_API_KEY: secret("GEMINI_API_KEY") });

export class ConfigError extends Error {}

export function parseConfig(env: Record<string, unknown>): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => i.message).join("; "));
  }
  if (parsed.data.ENGINE_MODE === "live") {
    const live = LiveSecrets.safeParse(env);
    if (!live.success) throw new ConfigError(live.error.issues.map((i) => i.message).join("; "));
  }
  return parsed.data;
}
