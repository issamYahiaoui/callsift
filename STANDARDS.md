# Standards

Shared by every repo in the series. Do not edit per repo.

## 4. Engineering standards (apply to every repo)

A session that cannot meet one of these says so in its report.

### 4.1 Architecture

Ports and adapters in every backend:

- `domain`: entities and pure logic. No framework, no I/O, no SDK imports.
- `application`: use cases that orchestrate domain objects through ports (interfaces).
- `adapters`: implementations of ports: database, LLM providers, agent SDKs, HTTP clients.
- `api` (or `cli`): thin transport layer. Validates input, calls one use case, maps the result.

Dependencies point inward only. An agent SDK is always an adapter behind a port.

Domain-driven design where the domain earns it (`agent-memory-ledger`: aggregates, value
objects, domain events). Benchmarks and small libraries stay simpler; no DDD ceremony in a
500-line package.

Design patterns are used when they remove a real problem and are named in an ADR when they
are: strategy for swappable algorithms, adapter for SDKs and providers, repository for
persistence, registry for plug-ins. No pattern for its own sake.

Clean code: small functions with one job, names that say what a thing is, no dead or
commented-out code, no god modules (a file over 400 lines needs a reason), typed errors
inside and error mapping at the boundary.

### 4.2 Python

- Python 3.12+, `uv`, `src/<package>/` layout.
- FastAPI. Pydantic v2 for every validation and data model at a boundary: requests, config, files, tool arguments, LLM outputs. `pydantic-settings` for config. SQLAlchemy 2 + Alembic when a database is needed. No hand-rolled validation.
- `ruff` (lint + format), `pyright` strict, `pytest`.

### 4.3 Node

- Node 22 LTS, `pnpm`, TypeScript `strict: true`, no `any` without a comment explaining why.
- NestJS with one module per bounded context; controllers thin, logic in providers, ports as abstract classes or injection tokens. Use the official `@nestjs/ai` and `@nestjs/mcp` modules for agent tools and MCP; do not hand-roll them.
- Drizzle ORM with drizzle-kit migrations for every SQL database. Never Prisma.
- Zod for every validation at a boundary: request bodies, config and environment, files, tool arguments, LLM outputs. NestJS pipes validate with Zod schemas. No class-validator, no hand-rolled checks.
- `eslint` + `prettier`, Vitest or Jest, Supertest.

### 4.4 Web, and a feedback layer in every repo

- Next.js App Router, TypeScript strict, Tailwind, shadcn/ui. Server components by default.
- The UI talks to the backend through one typed client module.
- Streaming chat UIs use the Vercel AI SDK `useChat` hook; Python backends emit its stream with the official `ai` Python package or the Pydantic AI adapter. Do not write a custom encoder.
- Only the pages the spec lists. No landing page.

Every repo has a UI or a feedback layer, so a visitor sees it work without reading code: a
Next.js UI for apps, a self-contained HTML report for eval tools, a readable terminal report
for CLIs, a runnable example with visible output for libraries, Grafana dashboards for the
observability pack.

### 4.5 Rust and Go

- Rust: stable toolchain, `cargo fmt`, `cargo clippy -- -D warnings`, `cargo test`, errors with `thiserror`, no `unsafe` without a comment explaining why, bindings through PyO3 (maturin) and napi-rs.
- Go: current stable Go, `gofmt`, `go vet`, `golangci-lint`, `go test ./...`, layout `cmd/` and `internal/`, no global state.
- Same architecture rule: domain logic has no I/O; I/O sits behind traits or interfaces.

### 4.6 LLM access and tests

- Every LLM, embedding, STT and TTS call goes through a port. Each port ships a deterministic fake.
- Every LLM adapter takes a configurable base URL and API key (contract C4).
- CI must pass with no API keys. Real providers run only when keys are present.
- Tests: unit tests for domain logic, one integration test per adapter, one end-to-end happy path per app. Do not weaken a test to make it pass.
- Before using any SDK, read its current documentation. These SDKs change monthly; do not rely on remembered APIs.

### 4.7 Observability and evals

- Instrument with OpenTelemetry using the GenAI semantic conventions, pinned to release v0.1.0 of `open-telemetry/semantic-conventions-genai` (still experimental; record the pinned version in an ADR). Span names: `chat {model}` for LLM calls, `execute_tool {tool}` for tool calls, `invoke_agent {agent}` for agent runs.
- Use what the SDK already emits: Pydantic AI, LiveKit Agents, Pipecat and the Vercel AI SDK export OpenTelemetry natively. Claude Agent SDK, OpenAI Agents SDK and LangGraph need a maintained instrumentation library or processor. Never hand-write spans an SDK can produce.
- Three signals: traces (one per agent run or request), metrics (latency, time to first token, input, output and cached tokens, cost, tool error rate), structured JSON logs carrying the trace id.
- Local stack as a compose profile (`docker compose --profile obs up`) using the `grafana/otel-lgtm` image. The app sends OTLP to the collector only.
- Dashboards as code in `ops/grafana/`, at least one per backend repo, linked from the README.
- Eval results are emitted as `gen_ai.evaluation.result` events with the git commit attached, so Grafana shows quality over time beside latency and cost.
- Telemetry is off unless the `obs` profile is up. Prompts and completions are not recorded by default. Secrets never go into span attributes.

### 4.8 README and visual identity

- Section order: banner (logo, display name, one-line pitch), badge row (CI, license, language version, at most five), demo (GIF or terminal recording, or a screenshot placeholder), quickstart in three commands or fewer, the headline number and how to reproduce it, the "By the numbers" table (4.13), how it works (Mermaid diagram), design decisions and tradeoffs, comparison with the closest existing tools (honest, with links), "Part of a series" table linking sibling repos, roadmap, license.
- Add a "When not to use this" section. Stating the limits is the strongest seniority signal a README has.
- Badges: at most three (CI, version or language, license). No badge walls, no stats cards, no visitor counters.
- Demo: right under the banner, per 4.15.
- Live link: the Cloudflare URL from 4.12, beside the demo.
- Benchmarks: a table with the exact command, the hardware and the commit beside it (see 4.13).
- Callouts: GitHub alerts (`> [!NOTE]`, `> [!WARNING]`), at most two per README, never consecutive.
- Diagram: Mermaid, or an SVG with light and dark variants.
- Logo: a single-weight line glyph as SVG in `assets/`, legible at 16 px, in a light and a dark file. Banner: about 1280 by 320, SVG, light and dark files, same layout in every repo with one accent colour per repo. Reference images through `<img>`; switch themes with the `#gh-light-mode-only` and `#gh-dark-mode-only` URL fragments. GitHub strips inline `<svg>`, `style`, `class` and `id`, so do not rely on them.
- Social preview: a 1280 by 640 PNG in `assets/social.png` for Issam to upload in the repo settings.
- H1 is `<emoji> <Display name>`, followed by one descriptive sentence. No emoji in other headings.
- Series footer: the block between `<!-- SERIES:START -->` and `<!-- SERIES:END -->` in the README is the same in every repo. Keep it at the bottom and do not edit it by hand.
- Repo description: `<emoji> <Display name>: <one-line pitch>`. Topics: `agent-series` plus 3 to 7 specific ones.
- Tone: plain statements and numbers. No superlatives, no "blazing fast".

### 4.9 Repo hygiene

- `docs/adr/` with one short ADR per significant decision (3 to 5 per repo).
- `.env.example`, a `Dockerfile` per service, `docker-compose.yml` that brings up everything, a `Makefile` with `dev`, `test`, `lint`, `typecheck`.
- GitHub Actions CI: lint, typecheck, test, docker build. MIT license.
- Conventional commits, small commits. Never commit secrets or `.env`.

### 4.10 Working rules for the implementing agent

- The repo is private. Do not change its visibility. Do not publish to npm, PyPI, crates.io or any registry. Never deploy or create cloud resources from the session itself; deployment happens only in CI (4.12).
- Standards change over time. At the start of every run, check the existing code against this file. If it breaks a rule (for example an ORM or validation library that is no longer allowed, or a missing release or deploy workflow), bring it in line first, in this run, then continue with the milestone.
- How much to do in a run is set by the two phases in 4.16: while the repo is not yet deliverable, finish as many milestones as the run allows; after that, one backlog item per run. The note at the top of `ROADMAP.md` about one milestone per session no longer applies.
- Branch: if `build` exists on the remote, check it out and merge `origin/main` into it; otherwise create `build` from `origin/main`. Commit there in small conventional commits, tick the milestone in `ROADMAP.md`, push, and open a pull request from `build` to `main` if none is open.
- Before pushing: run lint, typecheck and tests. If something fails and cannot be fixed in this run, push anyway with the failure described at the top of the pull request.
- Merge your own work; there is no human review step. After pushing, wait for CI on the pull request from `build` to `main`. When every check passes, merge it with a merge commit (not squash or rebase, so semantic-release sees each conventional commit) and keep the `build` branch. If CI fails, fix it in this run; if it cannot be fixed, leave the pull request open with the failure at the top of its description. Never merge a red pull request, never bypass checks.
- If the repo is deliverable and `BACKLOG.md` has no unchecked item, change nothing and say so.
- End every run with a short report: what was built, what was verified, what was not.

### 4.11 Definition of done (per repo)

1. `docker compose up` (or the documented single command for a binary or library) works from a clean clone.
2. `make lint typecheck test` passes locally and in CI with no API keys set.
3. Each acceptance criterion is covered by a test or shown in the README.
4. README complete per 4.8; ADRs written; dashboard provisioned where 4.7 applies.
5. `make stats` and `make bench` run in CI and the README's "By the numbers" table matches their output (4.13).
6. Merging to `main` cuts a release with a changelog entry (4.14).
7. The README demo exists and is regenerated from its script on release (4.15).
8. The deploy job exists, deploys and smoke-tests when the Cloudflare secrets are set, and skips with a notice when they are not (4.12).

### 4.12 Deployment on Cloudflare (every repo)

Every repo has a live surface on Cloudflare, deployed by CI after each release:

- Apps: the Next.js UI on Cloudflare Workers through the OpenNext adapter; FastAPI and NestJS services in Cloudflare Containers. Read the current Cloudflare docs for limits and pricing first.
- Libraries, CLIs and benchmarks: a small static site on Cloudflare (Workers static assets or Pages) with the docs, the demo, and the latest report or results.
- Data: Postgres on Neon through Cloudflare Hyperdrive, files in R2, Qdrant Cloud free tier where needed.
- `wrangler` config is committed. The deploy job runs after a release, uses the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets, and is skipped with a notice when they are absent. After deploying it smoke-tests the live URL and fails loudly if it is broken.
- The live URL goes in the README. Issam sets it as the repo's website.
- A deployed demo that spends LLM tokens runs on fakes by default. Real providers only behind a rate limit and a hard monthly budget cap.

Cloudflare is the deploy target only. Except for `callsift`, which was written for Workers, no
app code depends on the Workers runtime.

### 4.13 Numbers: generated, never typed

Every README carries a "By the numbers" table. The numbers come from scripts, are regenerated
in CI, and each row states how it was measured. A number nobody can reproduce is removed.

Every repo reports:

- Size: lines of code by language, split into source and tests (use `scc` or `tokei`). Small is the point: state what the code does in that many lines.
- Tests: count, line coverage, and wall time of the suite.
- Dependencies: number of direct runtime dependencies.
- Build: Docker image size, or binary size for Go and Rust.
- Performance: the repo's headline metric below, as p50 and p95 over a stated number of runs, with the machine, the commit and the date.

Benchmark rules: a warm-up phase, at least 30 measured runs, a monotonic clock, fakes with a
known fixed delay to measure the tool's own overhead separately from the provider, and the raw
results committed as JSON beside the table. Never report a single run or a best run.

`make stats` produces the table; `make bench` produces the performance rows; a CI job fails
if the README table is out of date.

| Repo | Headline metrics |
|---|---|
| `llm-replay-proxy` | Overhead added per request and per stream chunk; replay throughput; binary size |
| `tool-once` | Export and dispatch time per call; bundle size; runtime dependencies (target: one) |
| `agent-harness-shootout` | Success rate, tokens and latency per harness; overhead of each SDK against the baseline loop; baseline loop line count |
| `agent-trajectory-evals` | Trajectories asserted per second; plugin overhead per test |
| `agent-memory-ledger` | Recall on LongMemEval; recall latency at 10k and 100k memories; share of each write decision |
| `callsift` | Accuracy per field on public data; cost per call; processing time per call |
| `rag-pr-gate` | Recall@k, MRR, citation correctness; retrieval latency; eval duration in CI |
| `agent-tool-confirm` | Sign and verify time; token size in bytes |
| `voice-latency-bench` | Time to first audio per harness; harness overhead; word error rate by language |
| `voice-agent-evals` | Scenario run time; error of its latency measurement against a fake with a known delay |
| `agent-observability-grafana` | SDKs passing conformance; collector overhead per span |
| `llm-context-fit` | Time per fit at 1k messages; speed-up over a pure-Python equivalent |
| `prompt-cache-lint` | Requests linted per second; binary size |
| `llm-decide` | Calibration error; cost per decision, log-probabilities against sampling |
| `ai-crawl-readiness` | Time per site; binary size |

### 4.14 Releases, changelog, and a `main` that always works

- Conventional commits, enforced in CI (commitlint for TypeScript repos, a commit-message check for the others).
- `semantic-release` runs on every push to `main`: it derives the next version from the commits, writes `CHANGELOG.md`, tags, and publishes a GitHub Release with notes. Python, Rust and Go repos bump their own version files through semantic-release plugins or `exec` steps. Registry publishing (npm, PyPI, crates.io) is configured but disabled until the repo is public.
- `main` is always releasable. CI (lint, typecheck, tests, build, docker build) must pass on the pull request, and the release job runs only after CI passes on `main`.
- Every release is deployed and smoke-tested (4.12). A failed smoke test is reported on the release.
- Versions stay below `1.0.0` until the public API is stable.

### 4.15 A demo in every README

- Right under the banner: an animated GIF or short MP4 in `assets/` that shows the thing working in under 30 seconds and under 5 MB, with alt text and a still fallback image.
- Generated from a committed script, never recorded by hand: VHS `.tape` files for CLIs and libraries, Playwright recordings for UIs, and for a richer launch video a Remotion or Hyperframes composition in `demo/`.
- CI regenerates the demo on release, so it always shows the latest version.
- A walkthrough video as well: a 1 to 3 minute MP4 in `docs/` that walks through the main use case end to end with on-screen captions, generated from a committed script the same way. The README links it right under the short demo, and the Cloudflare site plays it.

### 4.16 Deliverable v1, then a backlog

A repo is deliverable when all of these hold on the `build` branch, ready to merge:

- every milestone in `ROADMAP.md` is ticked and every item of the definition of done (4.11) holds;
- semantic-release is configured and `CHANGELOG.md` exists (4.14);
- the Cloudflare deploy job and its smoke test exist (4.12);
- the README has the short demo and links the walkthrough video (4.15);
- the "By the numbers" table is generated (4.13);
- `BACKLOG.md` lists the next 8 to 12 improvements as an unchecked, ranked list, each sized for one session, with a one-line reason and an acceptance check.

After that the repo works from `BACKLOG.md`: one item per session, top first, delivered completely with tests and docs, then ticked. New ideas go at the bottom. Never reorder items Issam has reordered.

## 5. The chain and its contracts

Each repo is useful alone and plugs into the next.

```mermaid
flowchart LR
  TAPE[llm-replay-proxy] --> SHOOT
  ONCE[tool-once] --> LEDGER
  SHOOT[agent-harness-shootout] -- trajectories --> TRAIL[agent-trajectory-evals]
  LEDGER[agent-memory-ledger] -- MCP tools --> SHOOT
  GATE[rag-pr-gate] -- retriever tool --> SHOOT
  TRAIL --> GATE
  SIGN[agent-tool-confirm] --> LEDGER
  SIGN --> SHOOT
  FIT[llm-context-fit] --> SHOOT
  SHOOT --> WATCH[voice-latency-bench]
  TRAIL --> CALLER[voice-agent-evals]
  VERDICT[llm-decide] --> TRAIL
  TAPE --> THRIFT[prompt-cache-lint]
  BEACON[agent-observability-grafana] --- SHOOT
  BEACON --- LEDGER
  BEACON --- GATE
  BEACON --- WATCH
  SHOOT --> STACK[agent-stack]
  BEACON --> STACK
```

Contracts, fixed here so repos can be built in parallel and wired afterwards:

- **C1 Trajectory** (owned by `agent-trajectory-evals`, produced by `agent-harness-shootout`). JSON, versioned, and derivable from OpenTelemetry GenAI spans:

  ```json
  {
    "schema_version": "1",
    "run_id": "string", "task_id": "string", "harness": "string", "model": "string",
    "steps": [
      { "index": 0, "type": "tool_call", "name": "search", "arguments": {},
        "result": "string or object", "error": null, "duration_ms": 12 }
    ],
    "final_answer": "string",
    "stop_reason": "completed | step_limit | timeout | error",
    "usage": { "input_tokens": 0, "output_tokens": 0, "cached_tokens": 0, "cost_usd": 0.0 },
    "duration_ms": 0
  }
  ```

- **C2 Tool.** A name, a description, a JSON Schema for arguments, and a callable. In TypeScript this is `tool-once`; in Python, tools are defined with FastMCP and consumed through MCP.
- **C3 UI stream.** The Vercel AI SDK data stream protocol (UI message stream v1), produced by the official packages.
- **C4 Provider base URL.** Every LLM adapter takes a base URL and key, so pointing a repo at `llm-replay-proxy` (or any gateway) is a config change.
- **C5 Telemetry.** OpenTelemetry GenAI semantic conventions v0.1.0 over OTLP; eval scores as `gen_ai.evaluation.result`.

Rules: every repo works standalone from a clean clone; an integration with a sibling is an
optional adapter, off by default; no repo imports another repo's source.
