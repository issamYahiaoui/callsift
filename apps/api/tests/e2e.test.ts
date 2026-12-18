// End-to-end happy path through the real Worker app: login, single-clip analysis
// and a batch upload, with the deterministic engines (ENGINE_MODE=fake), a local
// D1 with the committed migrations, and a local R2 bucket. No API keys.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AnalysisResultSchema, type BatchId } from "@callsift/core";
import app from "../src/app";
import { buildContainer, LIMITS, type Env } from "../src/container";
import { BatchRunService, type DurableSteps } from "../src/services/batch-run.service";
import { traceStep, withTelemetry } from "../src/telemetry";

const CLIP = readFileSync(join(__dirname, "../../../eval/fixtures/spoken_injection.ogg"));
const CLIP_B = readFileSync(join(__dirname, "../../../eval/fixtures/injection_fr.ogg"));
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

type OtlpValue = { stringValue?: string };
type OtlpSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: { key: string; value: OtlpValue }[];
};
const attr = (s: OtlpSpan, key: string) =>
  s.attributes.find((a) => a.key === key)?.value.stringValue;
type OtlpBody = { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };

describe("telemetry", () => {
  const worker = withTelemetry<Env>({ fetch: (req, e, ctx) => app.fetch(req, e, ctx) });
  const collector = "http://collector.test:4318";

  /** Run `fn` with the collector and the Workers globals stubbed; return what it exported. */
  async function captured(fn: () => Promise<void>) {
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
      await fn();
      const spans = exported.flatMap((b) =>
        b.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
      );
      return { exported, spans, logs: logs.map((l) => JSON.parse(l) as Record<string, unknown>) };
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  }

  /** Run one login + analyze-one through the Worker entry; return what reached the collector. */
  function analyzeOnce(workerEnv: Env) {
    return captured(async () => {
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
    });
  }

  /**
   * Upload a batch of two clips, then run it the way BatchWorkflow does: every
   * step body through `traceStep` (src/workflow.ts), here on a plain step loop.
   */
  async function batchOnce(workerEnv: Env) {
    const login = await call("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "demo", password: "demo-password" }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const clips = { "a.ogg": CLIP, "b.ogg": CLIP_B };
    const created = await call(
      "/api/batches",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          files: Object.entries(clips).map(([name, bytes]) => ({ name, size: bytes.length })),
        }),
      },
      cookie,
    );
    const { batch_id } = (await created.json()) as { batch_id: string };
    for (const [name, bytes] of Object.entries(clips)) {
      const put = await call(
        `/api/batches/${batch_id}/files/${name}`,
        { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } },
        cookie,
      );
      expect(put.status).toBe(200);
    }

    const di = buildContainer(workerEnv);
    const runner = new BatchRunService({
      analysis: di.batchAnalysis,
      batches: di.repos.batches,
      files: di.repos.files,
      usage: di.repos.usage,
      storage: di.storage,
      audioJobs: di.audioJobs,
      chunk: LIMITS.workflowChunk,
    });
    const steps: DurableSteps = {
      do: (name, fn) => traceStep(workerEnv, { workflow: "BatchWorkflow", step: name }, fn),
      sleep: async () => {},
    };
    const out = await captured(() => runner.run(batch_id as BatchId, steps));
    const detail = await call(`/api/batches/${batch_id}`, {}, cookie);
    const { batch } = (await detail.json()) as { batch: { status: string } };
    return { ...out, status: batch.status };
  }

  it("exports nothing when OTEL_EXPORTER_OTLP_ENDPOINT is unset", async () => {
    const { exported, logs } = await analyzeOnce(env);
    expect(exported).toHaveLength(0);
    const line = logs.find((l) => l.msg);
    expect(line).toMatchObject({ level: "info", msg: "analyze-one finished", ok: true });
    expect(line).not.toHaveProperty("trace_id");
  });

  it("exports a trace with one GenAI span per engine and logs carrying its trace id", async () => {
    const { spans, logs } = await analyzeOnce({
      ...env,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    } as Env);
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
    const line = logs.find((l) => l.msg === "analyze-one finished");
    expect(line?.trace_id).toBe(chat.traceId);
  });

  it("exports nothing from a batch run when telemetry is off", async () => {
    const { exported, status } = await batchOnce(env);
    expect(status).toBe("done");
    expect(exported).toHaveLength(0);
  });

  it("gives every batch Workflow step its own trace, with the analyze-one GenAI spans", async () => {
    const { spans, status } = await batchOnce({
      ...env,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    } as Env);
    expect(status).toBe("done");

    const roots = spans.filter((s) => s.name.startsWith("workflow.step "));
    const names = roots.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "workflow.step plan",
        "workflow.step batch-audio:submit",
        "workflow.step process:a.ogg",
        "workflow.step process:b.ogg",
        "workflow.step finalize",
      ]),
    );
    // One trace per step: every step ran once, and no two steps share a trace id.
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(roots.map((s) => s.traceId)).size).toBe(roots.length);
    expect(roots.every((s) => !s.parentSpanId)).toBe(true);

    const inTrace = (root: OtlpSpan) =>
      spans.filter((s) => s.traceId === root.traceId && s !== root);
    for (const clip of ["a.ogg", "b.ogg"]) {
      const root = roots.find((s) => s.name === `workflow.step process:${clip}`)!;
      expect(attr(root, "callsift.workflow.step")).toBe(`process:${clip}`);
      expect(attr(root, "faas.trigger")).toBe("other");
      const children = inTrace(root);
      // The audio verdict came from the batch job; the per-clip engines ran here.
      expect(children.map((s) => s.name).sort()).toEqual([
        "chat fake-text",
        "transcribe fake-transcribe",
      ]);
      expect(children.every((s) => s.parentSpanId === root.spanId)).toBe(true);
    }
    // The batch job's audio calls: one span per clip, in the step that collected them.
    const collect = roots.find((s) => s.name === "workflow.step batch-audio:collect:0")!;
    const audio = inTrace(collect);
    expect(audio.map((s) => s.name)).toEqual(["chat fake-audio", "chat fake-audio"]);
    expect(audio.every((s) => s.attributes.some((a) => a.key === "callsift.batch_job"))).toBe(true);
    expect(
      audio.every((s) => s.attributes.some((a) => a.key === "gen_ai.usage.input_tokens")),
    ).toBe(true);
  });
});
