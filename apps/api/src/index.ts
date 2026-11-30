// Worker entry: build the container per request, mount the API. That's all.
import { Hono } from "hono";
import { buildContainer, type Container, type Env } from "./container";
import { createApi } from "./http/controllers";

export { BatchWorkflow } from "./workflow";
// The container-backed Durable Object. Exported unconditionally because wrangler
// resolves the class at deploy time; whether it is ever INSTANTIATED is decided
// by the ACOUSTIC_SIDECAR flag in the composition root.
export { AcousticSidecar } from "./sidecar.do";

const app = new Hono<{ Bindings: Env; Variables: { di: Container } }>();

app.use("/api/*", async (c, next) => {
  c.set("di", buildContainer(c.env));
  await next();
  // Never cache API responses: they are session state, and a cached body can
  // outlive the schema that produced it. public/_headers covers static assets only,
  // so Worker responses (incl. CSV/JSON downloads) need nosniff set here.
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

app.route("/api", createApi());

export default app;
