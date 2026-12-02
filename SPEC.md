# Spec: callsift

Read `STANDARDS.md` first; it applies to everything here.

## `callsift` — 🎧 Callsift

**Pitch.** Classify call recordings into a strict QA schema using several engines fused by deterministic rules, with reproducible evals.

**Why it exists.** A working audio pipeline with evals: several engines, deterministic fusion,
and numbers anyone can reproduce from public data.

**Stack.** TypeScript monorepo: pure domain package, Hono API on Cloudflare Workers, Next.js web, Python sidecar and Python evals. It keeps this stack.

**Scope of this pass (polish, not rewrite).**
- Re-run the public-data evals after the prompt generalisation and publish the new numbers.
- Add lint and format config (ESLint, Prettier, ruff), keep typecheck and the existing tests green.
- Add a compose file for local development where the Workers runtime allows it; document the rest.
- README per the standard, logo and banner, ADRs for fusion rules, cost caps and batch fallback.

**Acceptance.**
- The repository-wide secret and privacy scan passes.
- All existing tests pass; CI green.
- Every number in the README is reproducible from public data with one documented command.

**Milestones**
- [ ] M1 Lint and format config, CI green, repository-wide leak scan documented in `docs/`
- [ ] M2 Re-run public-data evals, update numbers and reports
- [ ] M3 README, logo and banner, ADRs
