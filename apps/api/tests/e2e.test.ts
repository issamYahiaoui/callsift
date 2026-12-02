// End-to-end happy path through the real Worker app: login, single-clip analysis
// and a batch upload, with the deterministic engines (ENGINE_MODE=fake), a local
// D1 with the committed migrations, and a local R2 bucket. No API keys.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AnalysisResultSchema } from "@callsift/core";
import app from "../src/app";
import type { Env } from "../src/container";
import { withTelemetry } from "../src/telemetry";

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

type OtlpSpan = { name: string; traceId: string; attributes: { key: string }[] };
type OtlpBody = { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };

describe("telemetry (STANDARDS 4.7)", () => {
  const worker = withTelemetry<Env>({ fetch: (req, e, ctx) => app.fetch(req, e, ctx) });
  const collector = "http://collector.test:4318";

  /** Run one login + analyze-one through the Worker entry; return what reached the collector. */
  async function analyzeOnce(workerEnv: Env) {
    const exported: OtlpBody[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(collector)) return realFetch(input, init);
      const body = input instanceof Request ? await input.text() : String(init?.body);
      exported.push(JSON.parse(body) as OtlpBody);
      return new Response("{}", { status: 200 });
    });
    // Workers runtime global the instrumentation waits on before flushing.
    vi.stubGlobal("scheduler", {
      wait: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    });
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => logs.push(line));
    try {
      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil: (p: Promise<unknown>) => pending.push(p),
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const send = async (path: string, init: RequestInit = {}) => {
        const res = await worker.fetch!(
          new Request(`https://callsift.test${path}`, init) as Parameters<
            NonNullable<typeof worker.fetch>
          >[0],
          workerEnv,
          ctx,
        );
        await Promise.all(pending.splice(0));
        return res;
      };
      const login = await send("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "demo", password: "demo-password" }),
      });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      const analyzed = await send("/api/analyze-one?name=clip.ogg", {
        method: "POST",
        body: CLIP,
        headers: { cookie },
      });
      expect(analyzed.status).toBe(200);
      return { exported, logs };
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  }

  it("exports nothing when OTEL_EXPORTER_OTLP_ENDPOINT is unset", async () => {
    const { exported, logs } = await analyzeOnce(env);
    expect(exported).toHaveLength(0);
    const line = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg);
    expect(line).toMatchObject({ level: "info", msg: "analyze-one finished", ok: true });
    expect(line).not.toHaveProperty("trace_id");
  });

  it("exports a trace with one GenAI span per engine and logs carrying its trace id", async () => {
    const { exported, logs } = await analyzeOnce({
      ...env,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    } as Env);
    const spans = exported.flatMap((b) =>
      b.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
    );
    const names = spans.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining(["chat fake-audio", "transcribe fake-transcribe", "chat fake-text"]),
    );
    const chat = spans.find((s) => s.name === "chat fake-audio")!;
    expect(chat.attributes.map((a) => a.key)).toEqual(
      expect.arrayContaining([
        "gen_ai.operation.name",
        "gen_ai.provider.name",
        "gen_ai.request.model",
      ]),
    );
    const line = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.msg === "analyze-one finished");
    expect(line?.trace_id).toBe(chat.traceId);
  });
});
