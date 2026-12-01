# 1. Fuse engines with deterministic rules, not a learned or LLM judge

Status: accepted

## Context

Each clip is judged by an audio LLM (Gemini), an ASR pass (Whisper) and a
transcript-only tone vote (Llama). They come from different model lineages, so
their failures are less correlated, but they disagree often. Something has to
decide the final nine fields, and the decision must be explainable per clip and
reproducible in tests.

## Decision

`packages/core/src/fusion.ts` combines the engines with fixed rules built on one
principle: the text vote may move a label only toward something it has explicit
lexical evidence for, or veto a claim whose lexical support is measurably
absent. Acoustic fields (noise, overlap) stay with the audio engine; deterministic
signals (ASR gaps, Opus packet statistics) override where they are reliable.
Residual hard disagreement goes to a capped tiebreak call. Every rule records a
note that is stored with the result. The pattern is a strategy per field behind
one `fuse()` function.

## Consequences

- Every output can be traced to the rule that produced it (the dashboard's row
  expander shows the notes), and the rules are unit-tested without a network.
- Three engine calls per clip instead of one, and the rules need maintenance.
- Rules can overfit the audio they were written against; the public probe set
  (`eval/probe/`) exists to catch that, and `--baseline` measures whether fusion
  beats a single audio call. Details in `docs/design.md` section 4.
