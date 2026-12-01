// End-to-end happy path through the real Worker app: login, single-clip analysis
// and a batch upload, with the deterministic engines (ENGINE_MODE=fake), a local
// D1 with the committed migrations, and a local R2 bucket. No API keys.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AnalysisResultSchema } from "@callsift/core";
import app from "../src/app";
import type { Env } from "../src/container";

const CLIP = readFileSync(join(__dirname, "../../../eval/fixtures/spoken_injection.ogg"));
const allow = { limit: async () => ({ success: true }) } as unknown as RateLimit;

/** In workerd a request body has a known length; a Node stream does not, so buffer it. */
function knownLength(bucket: R2Bucket): R2Bucket {
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop !== "put") return Reflect.get(target, prop);
      return async (key: string, body: ReadableStream | null, opts?: R2PutOptions) =>
        target.put(key, body ? await new Response(body).arrayBuffer() : null, opts);
    },
  });
}

let mf: Miniflare;
let env: Env;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: ["DB"],
    r2Buckets: ["AUDIO"],
  });
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  const dir = join(__dirname, "..", "drizzle");
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith(".sql"))
    .sort()) {
    for (const s of readFileSync(join(dir, f), "utf8").split("--> statement-breakpoint")) {
      if (s.trim()) await db.prepare(s).run();
    }
  }
  env = {
    DB: db,
    AUDIO: knownLength((await mf.getR2Bucket("AUDIO")) as unknown as R2Bucket),
    AI: {} as Ai,
    BATCH_WF: { create: async () => ({ id: "wf_1" }) } as unknown as Workflow,
    SIDECAR: {} as DurableObjectNamespace,
    LOGIN_RL: allow,
    API_RL: allow,
    ANALYZE_RL: allow,
    ENGINE_MODE: "fake",
    AUTH_USERNAME: "demo",
    AUTH_PASSWORD: "demo-password",
    SESSION_SECRET: "x".repeat(32),
    PROCESSING_ENABLED: "true",
    DAILY_BUDGET_MIN: "500",
    TOTAL_BUDGET_MIN: "2000",
  };
}, 30_000);

afterAll(async () => {
  await mf?.dispose();
});

const call = (path: string, init: RequestInit = {}, cookie = "") =>
  app.request(
    `https://callsift.test${path}`,
    { ...init, headers: { ...(init.headers ?? {}), cookie } },
    env,
  );

describe("end to end (fake engines)", () => {
  it("logs in, classifies one clip into the 9-field contract, and runs a batch upload", async () => {
    const login = await call("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "demo", password: "demo-password" }),
    });
    expect(login.status).toBe(204);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;

    const analyzed = await call(
      "/api/analyze-one?name=clip.ogg",
      { method: "POST", body: CLIP },
      cookie,
    );
    expect(analyzed.status).toBe(200);
    const body = (await analyzed.json()) as { ok: boolean; result: unknown; costUsd: number };
    expect(body.ok).toBe(true);
    expect(AnalysisResultSchema.safeParse(body.result).success).toBe(true);
    expect(body.costUsd).toBe(0);

    const created = await call(
      "/api/batches",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: [{ name: "clip.ogg", size: CLIP.length }] }),
      },
      cookie,
    );
    expect(created.status).toBe(200);
    const { batch_id } = (await created.json()) as { batch_id: string };

    const uploaded = await call(
      `/api/batches/${batch_id}/files/clip.ogg`,
      { method: "PUT", body: CLIP, headers: { "content-length": String(CLIP.length) } },
      cookie,
    );
    expect(uploaded.status).toBe(200);

    const started = await call(`/api/batches/${batch_id}/start`, { method: "POST" }, cookie);
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ workflow_id: "wf_1" });

    const detail = await call(`/api/batches/${batch_id}`, {}, cookie);
    const { batch } = (await detail.json()) as { batch: { status: string; totalFiles: number } };
    expect(batch).toMatchObject({ status: "processing", totalFiles: 1 });
  });
});
