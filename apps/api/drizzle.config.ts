import { defineConfig } from "drizzle-kit";

// Generates SQL migrations only; `wrangler d1 migrations apply` applies them,
// so no Cloudflare credentials are needed here.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/adapters/db/schema.ts",
  out: "./drizzle",
});
