# 4. Drizzle on D1, and Zod at every boundary

Status: accepted

## Context

The repository adapter held hand-written SQL strings and a `schema.sql` file;
request bodies, the Worker environment and the sidecar's response were cast
rather than validated. The series standards require Drizzle with drizzle-kit
migrations for SQL and Zod for every boundary in TypeScript.

## Decision

- `apps/api/src/adapters/db/schema.ts` is the single definition of the tables.
  `drizzle-kit generate` writes SQL migrations to `apps/api/drizzle/`, and
  `wrangler d1 migrations apply` applies them (`migrations_dir` in
  `wrangler.jsonc`). The repositories in `adapters/d1.ts` use Drizzle's query
  builder (the repository pattern behind the ports in `packages/core`).
- Request bodies and queries are validated by `@hono/zod-validator` with the
  API's error envelope; the environment is parsed by one Zod schema that fails
  closed on missing secrets; the sidecar's response schema lives in core and the
  adapter validates every response against it.

## Consequences

The adapter is tested against a real local D1 (Miniflare) with the committed
migrations. Existing deployments created from the old `schema.sql` already have
the tables: mark `0000_init` as applied (insert it into `d1_migrations`) before
running new migrations.
