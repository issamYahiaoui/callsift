"use client";

import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleDashed,
  Loader2,
  Minus,
  XCircle,
} from "lucide-react";
import { Badge } from "./ui/badge";

const STATUS_META = {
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

export function StatusPill({ status }) {
  const meta = STATUS_META[status] ?? STATUS_META.created;
  const StatusIcon = meta.icon;
  return (
    <Badge variant={meta.variant}>
      <StatusIcon className={meta.spin ? "animate-spin" : undefined} />
      {status.replaceAll("_", " ")}
    </Badge>
  );
}

/* Tone dots run the system's escalation ramp — meta grey, success, warning,
   the shared #FF5C47 wash stop, error. The dot carries the vivid value (size
   makes it readable); the label takes the darkened rung of the same hue. The
   word always accompanies the colour, so a CVD reader never depends on it. */
const TONE_DOT = {
  neutral: "bg-ink-meta",
  satisfied: "bg-good",
  frustrated: "bg-warn",
  upset: "bg-serious",
  distressed: "bg-crit",
};
const TONE_TEXT = {
  neutral: "text-ink-secondary",
  satisfied: "text-good-foreground",
  frustrated: "text-warn-foreground",
  upset: "text-serious-foreground",
  distressed: "text-crit-foreground",
};

export function TonePill({ tone }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${TONE_TEXT[tone] ?? ""}`}
    >
      <span className={`size-2 rounded-full ${TONE_DOT[tone] ?? "bg-ink-meta"}`} />
      {tone}
    </span>
  );
}

/* Interface glyphs are ink or meta-grey icons in currentColor — no unicode marks. */
export const Bool = ({ value }) =>
  value ? (
    <Check className="size-4 text-ink" aria-label="yes" />
  ) : (
    <Minus className="size-4 text-ink-faint" aria-label="no" />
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
];

/** Fields matching the uploaded label (confidence excluded). */
export function LabelMatch({ result, expected }) {
  if (!expected) return <span className="text-muted-foreground">—</span>;
  const hits = SCORED.filter((k) => {
    if (k !== "background_noise_type") return result[k] === expected[k];
    const got = String(result[k] ?? "").toLowerCase();
    const want = String(expected[k] ?? "").toLowerCase();
    return got === want || (want && got.includes(want.split(" ").pop()));
  }).length;
  const variant = hits === SCORED.length ? "good" : hits >= 6 ? "warn" : "crit";
  return (
    <Badge variant={variant} title="fields matching the provided label">
      {hits}/{SCORED.length}
    </Badge>
  );
}
