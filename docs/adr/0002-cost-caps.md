# 2. Make worst-case spend arithmetic

Status: accepted

## Context

Reasoning tokens bill at the output rate, a batch can hold 500 files, and a
misconfigured model or a runaway retry loop can spend money with no one watching.

## Decision

- Pin the primary model to `gemini-3.1-flash-lite` with `thinkingBudget: 0`, and
  guard the request config with unit tests as cost invariants.
- Hard caps: 500 files per batch, 100 MB per file, a daily and a total
  audio-minute budget (`DAILY_BUDGET_MIN`, `TOTAL_BUDGET_MIN`) checked in D1
  before every file step. Over-budget files are recorded as `skipped (budget)`.
- The tiebreak is capped at 15% of a batch and only runs on clips of 45 s or more.
- `PROCESSING_ENABLED=false` is a kill switch that needs no code change.
- The deployed demo runs on the fake engines (`ENGINE_MODE=fake`, ADR 5).

## Consequences

Worst-case daily spend is the daily budget times the per-minute rate. Very short
clips can exceed the per-minute target individually because cost has a fixed
per-clip part; the aggregate holds. A budget check is a D1 read per file step.
