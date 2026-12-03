// The playground's logic, free of React: validate what the visitor typed, run the
// real fusion rules from @callsift/core on it, and compare the outcome with the
// result the live engines recorded. Nothing here does I/O; the page passes bytes in.
import { z } from "zod";
import {
  AnalysisResultSchema,
  AudioVerdictSchema,
  MIN_TRANSCRIPT_WORDS,
  TextVerdictSchema,
  fuse,
  inspectOggOpus,
  type AnalysisResult,
  type EngineOutcome,
  type OpusContainerStats,
} from "@callsift/core";
import presetData from "./playground-presets.json";

/** Bigger than any engine JSON a person would type; keeps a pasted blob from freezing the tab. */
export const MAX_INPUT_CHARS = 20_000;
/** The clip is read in the browser; past this size the tab, not the rules, becomes the limit. */
export const MAX_CLIP_BYTES = 25 * 1024 * 1024;

/** The ASR measurements fusion reads. The transcript itself never reaches the rules. */
const AsrSchema = z
  .object({
    durationSec: z.number().min(0).max(36_000),
    wordCount: z.number().int().min(0),
    languageProb: z.number().min(0).max(1),
    longestGapSec: z.number().min(0),
    meanLogprob: z.number().max(0),
  })
  .strict();

const FailedEngineSchema = z.object({ error: z.string().min(1) }).strict();

/** Each engine either answered or failed; fusion handles both. */
export const PlaygroundInputSchema = z
  .object({
    audio: z.union([AudioVerdictSchema.strict(), FailedEngineSchema]),
    text: z.union([TextVerdictSchema.strict(), FailedEngineSchema]),
    asr: AsrSchema,
  })
  .strict();
export type PlaygroundInput = z.infer<typeof PlaygroundInputSchema>;

const PresetSchema = z.object({
  id: z.string(),
  title: z.string(),
  rule: z.string(),
  source: z.object({
    clip: z.string(),
    description: z.string(),
    dataset: z.string(),
    datasetUrl: z.url(),
    license: z.string(),
    label: AnalysisResultSchema.partial(),
  }),
  input: PlaygroundInputSchema,
  recorded: z.object({ result: AnalysisResultSchema, notes: z.array(z.string()) }),
});
export type Preset = z.infer<typeof PresetSchema>;

export const PRESETS: Preset[] = z.array(PresetSchema).min(2).max(4).parse(presetData);

export type ParseResult = { ok: true; input: PlaygroundInput } | { ok: false; errors: string[] };

/** JSON text -> validated input, or messages a person can act on. */
export function parseInput(text: string): ParseResult {
  if (text.length > MAX_INPUT_CHARS) {
    return { ok: false, errors: [`Input is over ${MAX_INPUT_CHARS.toLocaleString()} characters.`] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`Not valid JSON: ${(err as Error).message}`] };
  }
  const parsed = PlaygroundInputSchema.safeParse(raw);
  if (parsed.success) return { ok: true, input: parsed.data };
  return {
    ok: false,
    errors: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`),
  };
}

export const formatInput = (input: PlaygroundInput) => JSON.stringify(input, null, 2);

function outcome<T>(v: T | { error: string }): EngineOutcome<T> {
  return typeof v === "object" && v !== null && "error" in v
    ? { ok: false, error: v.error, ms: 0, costUsd: 0 }
    : { ok: true, data: v, ms: 0, costUsd: 0 };
}

export type PlaygroundRun =
  | {
      ok: true;
      result: AnalysisResult;
      notes: string[];
      agreement: number;
      /** Fusion would ask the tiebreak engine, which the playground does not call. */
      wantTiebreak: boolean;
    }
  | { ok: false; error: string };

/** Runs the production fusion rules. `container` is the clip's Ogg/Opus evidence, if any. */
export function runFusion(input: PlaygroundInput, container: OpusContainerStats | null) {
  const audio = outcome(input.audio);
  const text = outcome(input.text);
  // The live pipeline only asks for a text vote when the transcript is long enough;
  // the same gate applies here, so the playground cannot fuse a vote production would skip.
  const vote: typeof text =
    text.ok && input.asr.wordCount < MIN_TRANSCRIPT_WORDS
      ? { ok: false, error: "skipped: transcript too short", ms: 0, costUsd: 0 }
      : text;
  const out = fuse({
    audio,
    acoustic: {
      ok: true,
      ms: 0,
      costUsd: 0,
      data: {
        ...input.asr,
        transcript: "",
        language: audio.ok ? audio.data.language : "",
        interruptionCount: 0,
      },
    },
    text: vote,
    container,
  });
  if (!out.ok) return { ok: false, error: out.error } satisfies PlaygroundRun;
  return {
    ok: true,
    result: out.result,
    notes: out.notes,
    agreement: out.agreement,
    wantTiebreak: out.wantTiebreak,
  } satisfies PlaygroundRun;
}

/** The fields where a fused result differs from the recorded one. */
export function diffResult(a: AnalysisResult, b: AnalysisResult): (keyof AnalysisResult)[] {
  return (Object.keys(a) as (keyof AnalysisResult)[]).filter((k) => a[k] !== b[k]);
}

export type ClipEvidence = { ok: true; stats: OpusContainerStats } | { ok: false; error: string };

/** Reads the container evidence from a clip's bytes, the way the Worker does. */
export function inspectClip(bytes: Uint8Array): ClipEvidence {
  if (bytes.length > MAX_CLIP_BYTES) {
    return { ok: false, error: "The file is over 25 MB; pick a shorter clip." };
  }
  const stats = inspectOggOpus(bytes);
  return stats
    ? { ok: true, stats }
    : {
        ok: false,
        error:
          "Not an Ogg/Opus stream, so there is no codec evidence to read. Phone recordings exported as .ogg or .opus work.",
      };
}
