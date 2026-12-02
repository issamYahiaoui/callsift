// HTTP layer: parse the request, call a service, shape the response. No business
// rules live here — swapping Hono for Express would only rewrite this file.
import { Hono, type Context } from "hono";
import type { Container, Env } from "../container";
import { LIMITS } from "../container";
import { AppError } from "@callsift/core";
import { jsonError } from "./http-errors";
import { normalizeName } from "@callsift/core";
import { toCsv, toDiagnosticsCsv, toResultsJson } from "@callsift/core";
import { authMiddleware, clearCookie, mintCookie, safeEqual } from "./session";
import { AnalyzeQuery, CreateBatchBody, LoginBody } from "./schemas";
import { validate } from "./validate";
import { errorFields, log } from "../log";

type Ctx = { Bindings: Env; Variables: { di: Container } };

export function createApi(): Hono<Ctx> {
  const api = new Hono<Ctx>();
  const di = (c: { get: (k: "di") => Container }) => c.get("di");

  // ---------- public ----------
  api.get("/health", (c) => c.json({ ok: true, version: "2.0.0" }));

  api.post("/login", async (c, next) => {
    const { limiters } = di(c);
    if (!(await limiters.login.allow(c.req.header("cf-connecting-ip") ?? "unknown"))) {
      return jsonError(c, 429, "rate_limited", "Too many attempts. Try again in a minute.");
    }
    await next();
  });

  api.post("/login", validate("json", LoginBody), async (c) => {
    const { auth } = di(c);
    const body = c.req.valid("json");
    const [userOk, passOk] = await Promise.all([
      safeEqual(body.username, auth.username),
      safeEqual(body.password, auth.password),
    ]);
    if (!userOk || !passOk) {
      await new Promise((r) => setTimeout(r, 500)); // flat delay on failure
      return jsonError(c, 401, "bad_credentials", "Wrong username or password");
    }
    await mintCookie(c, auth.secret, LIMITS.sessionMaxAgeS);
    return c.body(null, 204);
  });

  // ---------- authed ----------
  api.use(
    "*",
    authMiddleware((c) => di(c).auth.secret),
  );
  api.use("*", async (c, next) => {
    if (!(await di(c).limiters.api.allow(c.req.header("cf-connecting-ip") ?? "session"))) {
      return jsonError(c, 429, "rate_limited", "Too many requests; slow down a little.");
    }
    await next();
  });

  api.get("/me", (c) => c.json({ ok: true }));
  api.post("/logout", (c) => {
    clearCookie(c);
    return c.body(null, 204);
  });

  // ---------- batches ----------
  api.post("/batches", validate("json", CreateBatchBody), async (c) => {
    const body = c.req.valid("json");
    const { batchId, validation } = await di(c).batches.createFromManifest({
      manifestName: body.manifest_name ?? null,
      rows: body.manifest_rows,
      files: body.files,
      processUnmatched: body.process_unmatched,
    });
    return c.json({ batch_id: batchId, validation });
  });

  api.put("/batches/:id/files/:name", async (c) => {
    await di(c).batches.upload(
      c.req.param("id"),
      normalizeName(c.req.param("name")),
      c.req.raw.body,
      Number(c.req.header("content-length") || 0),
    );
    return c.json({ ok: true });
  });

  api.post("/batches/:id/start", async (c) => {
    const { workflowId } = await di(c).batches.start(c.req.param("id"));
    return c.json({ workflow_id: workflowId });
  });

  api.get("/batches", async (c) => c.json(await di(c).batches.list()));

  api.get("/batches/:id", async (c) => {
    const { batch, files, usageToday } = await di(c).batches.detail(c.req.param("id"));
    return c.json({ batch, files, usage_today: usageToday });
  });

  api.delete("/batches/:id", async (c) => c.json(await di(c).batches.remove(c.req.param("id"))));

  api.get("/batches/:id/files/:name/detail", async (c) =>
    c.json(
      await di(c).batches.fileDiagnostics(c.req.param("id"), normalizeName(c.req.param("name"))),
    ),
  );

  // ---------- exports ----------
  api.get("/batches/:id/download.csv", async (c) => {
    const { files } = await di(c).batches.detail(c.req.param("id"));
    return csv(c, toCsv(files), `results_${c.req.param("id")}.csv`);
  });

  api.get("/batches/:id/diagnostics.csv", async (c) => {
    const { files } = await di(c).batches.detail(c.req.param("id"));
    return csv(c, toDiagnosticsCsv(files), `diagnostics_${c.req.param("id")}.csv`);
  });

  api.get("/batches/:id/download.json", async (c) => {
    const { files } = await di(c).batches.detail(c.req.param("id"));
    return c.body(JSON.stringify(toResultsJson(files), null, 2), 200, {
      "content-type": "application/json",
      "content-disposition": `attachment; filename="results_${c.req.param("id")}.json"`,
    });
  });

  // ---------- single-clip analysis ----------
  // The eval harness drives THIS path, so published numbers describe the shipped system.
  api.post("/analyze-one", validate("query", AnalyzeQuery), async (c) => {
    const { analysis, repos, limiters } = di(c);
    if (!(await limiters.analyze.allow("analyze"))) {
      return jsonError(c, 429, "rate_limited", "Analyze rate limit hit; retry shortly");
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length === 0) return jsonError(c, 400, "empty", "Empty body");
    if (bytes.length > LIMITS.maxFileBytes) return jsonError(c, 413, "too_large", "Max 100MB");

    const budget = await repos.usage.check(Math.max(30, bytes.length / 16000));
    if (!budget.allowed) return jsonError(c, 429, "budget", budget.reason ?? "budget reached");

    const q = c.req.valid("query");
    const result = await analysis.analyze(bytes, q.name, {
      allowTiebreak: !q.no_tiebreak,
      excludeNotes: q.exclude_notes,
      baseline: q.baseline,
      audioVia: q.batch_engine ? "batch" : "sync",
    });
    log("info", "analyze-one finished", { ok: result.ok, bytes: bytes.length });
    return c.json(result, result.ok ? 200 : 422);
  });

  api.all("*", (c) => jsonError(c, 404, "not_found", "No such endpoint"));

  // Domain errors carry their own status; everything else is a 500.
  api.onError((err, c) => {
    if (err instanceof AppError) return jsonError(c, err.status as 400, err.code, err.message);
    log("error", "unhandled error", { path: c.req.path, ...errorFields(err) });
    return jsonError(c, 500, "internal", "Unexpected server error");
  });

  return api;
}

const csv = (c: Context, body: string, filename: string) =>
  c.body(body, 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
  });
