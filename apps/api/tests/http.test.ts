// HTTP boundary: Zod schemas reject malformed requests before any service runs,
// and the config parser fails closed on missing secrets.
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { Container, Env } from "../src/container";
import { ConfigError, parseConfig, sidecarScope } from "../src/config";
import { createApi } from "../src/http/controllers";

const allow = { allow: async () => true };

function appWith(batches: Partial<Container["batches"]> = {}) {
  const di = {
    auth: { username: "u", password: "p", secret: "s".repeat(32) },
    limiters: { login: allow, api: allow, analyze: allow },
    batches,
  } as unknown as Container;
  const app = new Hono<{ Bindings: Env; Variables: { di: Container } }>();
  app.use("*", async (c, next) => {
    c.set("di", di);
    await next();
  });
  app.route("/api", createApi());
  return app;
}

const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function sessionCookie(app: ReturnType<typeof appWith>) {
  const res = await app.request("/api/login", json({ username: "u", password: "p" }));
  expect(res.status).toBe(204);
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

describe("request validation", () => {
  it("rejects a login body that is not an object of strings", async () => {
    const res = await appWith().request("/api/login", json({ username: 1 }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "bad_request" } });
  });

  it("rejects wrong credentials with 401", async () => {
    const res = await appWith().request("/api/login", json({ username: "u", password: "x" }));
    expect(res.status).toBe(401);
  });

  it("rejects a batch without a files array and never calls the service", async () => {
    const createFromManifest = vi.fn();
    const app = appWith({ createFromManifest } as Partial<Container["batches"]>);
    const cookie = await sessionCookie(app);
    const res = await app.request("/api/batches", {
      ...json({ manifest_rows: [] }),
      headers: { "content-type": "application/json", cookie },
    });
    expect(res.status).toBe(400);
    expect(createFromManifest).not.toHaveBeenCalled();
  });

  it("passes a valid batch body to the service with defaults applied", async () => {
    const createFromManifest = vi.fn(async () => ({ batchId: "b_1", validation: {} }));
    const app = appWith({ createFromManifest } as unknown as Partial<Container["batches"]>);
    const cookie = await sessionCookie(app);
    const res = await app.request("/api/batches", {
      ...json({ files: [{ name: "a.ogg", size: 3 }] }),
      headers: { "content-type": "application/json", cookie },
    });
    expect(res.status).toBe(200);
    expect(createFromManifest).toHaveBeenCalledWith({
      manifestName: null,
      rows: [],
      files: [{ name: "a.ogg", size: 3 }],
      processUnmatched: true,
    });
  });
});

describe("parseConfig", () => {
  const secrets = {
    GEMINI_API_KEY: "k",
    AUTH_USERNAME: "u",
    AUTH_PASSWORD: "p",
    SESSION_SECRET: "s",
  };

  it("fails closed when a secret is missing or empty", () => {
    expect(() => parseConfig({ ...secrets, SESSION_SECRET: "" })).toThrow(ConfigError);
    expect(() => parseConfig({ ...secrets, GEMINI_API_KEY: undefined })).toThrow(
      /wrangler secret put GEMINI_API_KEY/,
    );
  });

  it("needs no provider key in fake mode", () => {
    const { GEMINI_API_KEY: _key, ...noKey } = secrets;
    expect(parseConfig({ ...noKey, ENGINE_MODE: "fake" }).ENGINE_MODE).toBe("fake");
    expect(() => parseConfig(noKey)).toThrow(/GEMINI_API_KEY/);
  });

  it("parses flags and budgets with safe defaults", () => {
    const c = parseConfig({ ...secrets, PROCESSING_ENABLED: "true", DAILY_BUDGET_MIN: "oops" });
    expect(c.PROCESSING_ENABLED).toBe(true);
    expect(c.ACOUSTIC_SIDECAR).toBe("false");
    expect(c.DAILY_BUDGET_MIN).toBe(500);
    expect(c.TOTAL_BUDGET_MIN).toBe(2000);
  });

  it("scopes the acoustic sidecar to nowhere, batches only, or every path", () => {
    const scope = (v?: string) =>
      sidecarScope(parseConfig({ ...secrets, ...(v ? { ACOUSTIC_SIDECAR: v } : {}) }));
    expect(scope()).toEqual({ interactive: false, batch: false });
    expect(scope("false")).toEqual({ interactive: false, batch: false });
    expect(scope("batch")).toEqual({ interactive: false, batch: true });
    expect(scope("true")).toEqual({ interactive: true, batch: true });
    expect(() => scope("sometimes")).toThrow(ConfigError);
  });
});
