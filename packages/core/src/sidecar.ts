// The acoustic sidecar's response, as a Zod schema: the adapter validates every
// container response against it, and the TypeScript type is inferred from it.
import { z } from "zod";

const ClassScore = z.object({ label: z.string(), score: z.number() });
export type SidecarClassScore = z.infer<typeof ClassScore>;

export const SidecarSignalsSchema = z.object({
  schema: z.number(),
  decode: z.object({
    durationSec: z.number(),
    sampleRate: z.number(),
    samples: z.number(),
    sourceSampleRate: z.number(),
    sourceChannels: z.number(),
    sourceCodec: z.string(),
    sourceFormat: z.string(),
  }),
  /** The clip was longer than the sidecar's analysis window and was cut. */
  truncated: z.boolean(),
  /** ITU-T P.835 dimensions: speech quality, background intrusiveness, overall. */
  dnsmos: z
    .object({
      sig: z.number(),
      bak: z.number(),
      ovrl: z.number(),
      /** Worst window — intermittent damage a mean would bury. */
      bakMin: z.number(),
      ovrlMin: z.number(),
      windowsScored: z.number(),
      windowsAvailable: z.number(),
      windows: z.array(
        z.object({ tSec: z.number(), sig: z.number(), bak: z.number(), ovrl: z.number() }),
      ),
    })
    .nullable(),
  /** AudioSet tags over the whole clip and over the quietest frames (where noise lives). */
  yamnet: z
    .object({
      frames: z.number(),
      quietFrames: z.number(),
      top: z.array(ClassScore),
      quiet: z.array(ClassScore),
      note: z.string().optional(),
    })
    .nullable(),
  /** Share of frames pyannote's powerset head puts at >= 2 simultaneous speakers. */
  overlap: z
    .object({
      fraction: z.number(),
      seconds: z.number(),
      speechFraction: z.number(),
      frames: z.number(),
      frameSec: z.number(),
      chunks: z.number(),
    })
    .nullable(),
  /** Stage 2, report-only: dimensional affect. NEVER a fusion input. */
  ser: z
    .object({
      arousal: z.number().nullable(),
      valence: z.number().nullable(),
      dominance: z.number().nullable(),
      raw: z.record(z.string(), z.number()).optional(),
      cpuMs: z.number(),
    })
    .nullable(),
  cpuMs: z.number(),
  wallMs: z.number(),
  stageCpuMs: z.record(z.string(), z.number()).optional(),
  dnsmosError: z.string().optional(),
  yamnetError: z.string().optional(),
  overlapError: z.string().optional(),
  serError: z.string().optional(),
});

/**
 * What the acoustic sidecar measures. Every field is a MEASUREMENT, not a
 * judgement: DNSMOS P.835 scores, AudioSet class scores and a powerset overlap
 * count, produced by three ONNX models in a Cloudflare Container (see
 * apps/api/sidecar/). Any of the blocks may be null — a model that fails to load
 * degrades that one signal, never the clip.
 */
export type SidecarSignals = z.infer<typeof SidecarSignalsSchema>;
