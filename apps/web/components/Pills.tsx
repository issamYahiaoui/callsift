"use client";

import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleDashed,
  Loader2,
  Minus,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { AnalysisResult, BatchStatus, FileStatus, Tone } from "@callsift/core";
import { Badge, type BadgeVariant } from "./ui/badge";

const STATUS_META: Record<
  BatchStatus | FileStatus,
  { variant: BadgeVariant; icon: LucideIcon; spin?: boolean }
> = {
  done: { variant: "good", icon: CheckCircle2 },
  done_with_errors: { variant: "warn", icon: AlertTriangle },
  processing: { variant: "info", icon: Loader2, spin: true },
  created: { variant: "muted", icon: CircleDashed },
  uploaded: { variant: "muted", icon: CircleDashed },
  pending: { variant: "muted", icon: CircleDashed },
  failed: { variant: "crit", icon: XCircle },
  error: { variant: "crit", icon: XCircle },
  skipped: { variant: "warn", icon: AlertTriangle },
};

export function StatusPill({ status }: { status: BatchStatus | FileStatus }) {
  const meta = STATUS_META[status] ?? STATUS_META.created;
  const StatusIcon = meta.icon;
  return (
    <Badge variant={meta.variant}>
      <StatusIcon className={meta.spin ? "motion-safe:animate-spin" : undefined} />
      {status.replaceAll("_", " ")}
    </Badge>
  );
}

/* Tone is a word with a marker that darkens and fills as the tone escalates: an empty
   ring for neutral, then a hairline, a half, a full and a square marker. No hue. */
const TONE_DOT: Record<Tone, string> = {
  neutral: "border border-line-strong",
  satisfied: "border-2 border-ink",
  frustrated: "border-2 border-ink bg-[linear-gradient(90deg,var(--ink)_50%,transparent_50%)]",
  upset: "border-2 border-ink bg-ink",
  distressed: "rounded-none rotate-45 border-2 border-ink bg-ink",
};
const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-ink-secondary",
  satisfied: "text-ink",
  frustrated: "text-ink",
  upset: "text-ink",
  distressed: "text-ink",
};

export function TonePill({ tone }: { tone: Tone }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${TONE_TEXT[tone] ?? ""}`}
    >
      <span className={`size-2.5 rounded-full ${TONE_DOT[tone] ?? TONE_DOT.neutral}`} />
      {tone}
    </span>
  );
}

/* Interface glyphs are ink or meta-grey icons in currentColor — no unicode marks. */
export const Bool = ({ value }: { value: boolean }) =>
  value ? (
    <Check className="size-4 text-ink" aria-label="yes" />
  ) : (
    <Minus className="size-4 text-ink-meta" aria-label="no" />
  );

const SCORED = [
  "emotional_tone",
  "emotional_intensity",
  "background_noise_present",
  "background_noise_type",
  "background_noise_severity",
  "audio_quality",
  "speaker_overlap_present",
  "long_silence_present",
] as const satisfies readonly (keyof AnalysisResult)[];

/** Fields matching the uploaded label (confidence excluded). */
export function LabelMatch({
  result,
  expected,
}: {
  result: AnalysisResult;
  expected: Record<string, unknown> | null;
}) {
  if (!expected) return <span className="text-muted-foreground">—</span>;
  const hits = SCORED.filter((k) => {
    if (k !== "background_noise_type") return result[k] === expected[k];
    const got = String(result[k] ?? "").toLowerCase();
    const want = String(expected[k] ?? "").toLowerCase();
    return got === want || (want && got.includes(want.split(" ").pop() ?? ""));
  }).length;
  const variant: BadgeVariant = hits === SCORED.length ? "good" : hits >= 6 ? "warn" : "crit";
  return (
    <Badge variant={variant} title="fields matching the provided label">
      {hits}/{SCORED.length}
    </Badge>
  );
}
