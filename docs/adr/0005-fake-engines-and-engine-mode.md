# 5. Deterministic fake engines and ENGINE_MODE

Status: accepted

## Context

CI must pass with no API keys, the benchmark must separate Callsift's own
overhead from the providers', and a public demo must not spend tokens.

## Decision

Every engine port ships a fake (`apps/api/src/adapters/fake.ts`): the verdict is
a function of the clip's bytes, the delay is fixed and configurable, and the cost
is zero. `ENGINE_MODE=fake` wires the fakes in through the composition root and
needs no provider key; it is the default in `wrangler.jsonc`, so the deployed
demo runs on fakes. `ENGINE_MODE=live` needs `GEMINI_API_KEY` and uses Gemini and
Workers AI. The Gemini adapter takes its base URL from `GEMINI_BASE_URL`
(contract C4), so a gateway or replay proxy is configuration.

## Consequences

The end-to-end test, the smoke test, the demo recording and `make bench` all run
offline. Fake results say nothing about accuracy; accuracy numbers come only from
live runs on the public probe set.
