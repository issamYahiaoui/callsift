// Domain types that are not part of the output contract (that lives in contract.ts,
// derived from its Zod schema).
export type BatchId = string;
export type FileId = string;

/** Deterministic acoustic measurements derived from ASR segments. */
export type AcousticSignals = {
  transcript: string;
  wordCount: number;
  durationSec: number;
  language: string;
  languageProb: number;
  longestGapSec: number;
  meanLogprob: number;
  interruptionCount: number;
};

/** An expected failure with an HTTP status; anything else is a 500. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export {
  TONES,
  INTENSITIES,
  SEVERITIES,
  QUALITIES,
  type AnalysisResult,
  type AudioVerdict,
  type TextVerdict,
  type Tone,
} from "./contract";
