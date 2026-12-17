"use client";

// The batch view's results: status chips, the review controls (confidence, fusion notes,
// order) and the table, with one row expander per file for the engine details.
import { useCallback, useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { FileStatus, FileWithResult, Timings } from "@callsift/core";
import { getFileDiagnostics } from "../lib/api";
import { usePolling } from "../hooks/usePolling";
import {
  CONFIDENCE_CAPS,
  DEFAULT_QUERY,
  NOTE_FILTERS,
  NOTE_LABELS,
  SORTS,
  SORT_LABELS,
  STATUS_FILTERS,
  reviewQueue,
  statusCounts,
  type ConfidenceCap,
  type NoteFilter,
  type ReviewQuery,
  type Sort,
} from "../lib/review-queue";
import { Block, CodeBlock, JsonBlock } from "../components/Blocks";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Bool, LabelMatch, StatusPill, TonePill } from "../components/Pills";

const COLUMNS = [
  "file",
  "status",
  "tone",
  "intensity",
  "noise",
  "type",
  "severity",
  "quality",
  "overlap",
  "silence",
  "conf",
  "notes",
];
// The expanded row spans the whole (scrolling) table; its panel stays within the visible
// part of the block: the viewport minus the page gutters, the block's padding and borders.
const DIAG_WIDTH = "calc(100vw - 2 * clamp(16px, 3vw, 40px) - 34px)";
// Numbers line up on the right, under their header.
const NUMERIC = new Set(["conf", "notes"]);
const IN_FLIGHT = new Set<FileStatus>(["pending", "uploaded", "processing"]);

function Diagnostics({ batchId, name }: { batchId: string; name: string }) {
  const fetcher = useCallback(() => getFileDiagnostics(batchId, name), [batchId, name]);
  const { data, error } = usePolling(fetcher);

  if (error)
    return (
      <p className="text-sm text-muted-foreground">No engine details available for this file.</p>
    );
  if (!data) return <p className="text-sm text-muted-foreground">Loading engine details…</p>;

  const t: Partial<Timings> = data.timings ?? {};
  const stats = [
    ["agreement", data.agreement ?? "—"],
    ["tiebreak", data.tiebreakUsed ? "used" : "not needed"],
    ["asr", `${t.whisperMs ?? "—"} ms`],
    ["audio engine", `${t.geminiAudioMs ?? "—"} ms`],
    ["text vote", `${t.textVoteMs ?? "—"} ms`],
    ["total", `${t.totalMs ?? "—"} ms`],
    ["cost", data.costUsd != null ? `$${data.costUsd.toFixed(5)}` : "—"],
  ];
  const section = (label: string, value: unknown) =>
    value ? (
      <details key={label} className="stack" style={{ gap: 8 }}>
        <summary className="text-sm font-medium">{label}</summary>
        {typeof value === "string" ? (
          <CodeBlock title={label} source={value} lang="" />
        ) : (
          <JsonBlock title={`${label} · json`} value={value} />
        )}
      </details>
    ) : null;

  return (
    <div className="stack sticky left-4" style={{ gap: 12, maxWidth: DIAG_WIDTH }}>
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {stats.map(([k, val]) => (
          <span key={k}>
            <b className="font-semibold">{k} </b>
            <span className="text-muted-foreground">{val}</span>
          </span>
        ))}
      </div>
      {data.notes?.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {data.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {section("Audio engine", data.engines?.audio)}
      {section("Acoustic signals (ASR)", data.engines?.acoustic)}
      {section("Text vote", data.engines?.text)}
      {section("Tiebreak", data.engines?.tiebreak)}
      {section("Container (Opus bytes: bitrate, bandwidth)", data.engines?.container)}
      {section("Sidecar (DNSMOS · YAMNet · overlap)", data.engines?.sidecar)}
    </div>
  );
}

type ResultRowProps = {
  file: FileWithResult;
  batchId: string;
  hasLabels: boolean;
  expanded: boolean;
  onToggle: () => void;
};

function ResultRow({ file, batchId, hasLabels, expanded, onToggle }: ResultRowProps) {
  const span = COLUMNS.length - 2 + (hasLabels ? 1 : 0);

  if (IN_FLIGHT.has(file.status)) {
    return (
      <TableRow>
        <TableCell>{file.name}</TableCell>
        <TableCell>
          <StatusPill status={file.status} />
        </TableCell>
        <TableCell colSpan={span} className="text-muted-foreground">
          {file.status === "processing" ? "analyzing…" : "waiting…"}
        </TableCell>
      </TableRow>
    );
  }

  if (file.status !== "done" || !file.result) {
    const skipped = file.status === "skipped";
    return (
      <TableRow>
        <TableCell>{file.name}</TableCell>
        <TableCell>
          <StatusPill status={file.status} />
        </TableCell>
        <TableCell
          colSpan={span}
          className={`whitespace-normal ${skipped ? "text-muted-foreground" : "text-ink"}`}
        >
          {file.errorMessage || file.status}
        </TableCell>
      </TableRow>
    );
  }

  const r = file.result;
  return (
    <>
      <TableRow className="cursor-pointer" onClick={onToggle}>
        <TableCell>
          <button
            type="button"
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 font-medium text-ink underline-offset-4 hover:underline"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            <ChevronRight
              className={`size-3.5 motion-safe:transition-transform ${expanded ? "rotate-90" : ""}`}
            />
            {file.name}
          </button>
        </TableCell>
        <TableCell>
          <StatusPill status={file.status} />
        </TableCell>
        <TableCell>
          <TonePill tone={r.emotional_tone} />
        </TableCell>
        <TableCell>{r.emotional_intensity}</TableCell>
        <TableCell>
          <Bool value={r.background_noise_present} />
        </TableCell>
        <TableCell>{r.background_noise_type || "—"}</TableCell>
        <TableCell>{r.background_noise_severity}</TableCell>
        <TableCell>{r.audio_quality.replaceAll("_", " ")}</TableCell>
        <TableCell>
          <Bool value={r.speaker_overlap_present} />
        </TableCell>
        <TableCell>
          <Bool value={r.long_silence_present} />
        </TableCell>
        <TableCell className="text-right tabular-nums">{r.confidence.toFixed(2)}</TableCell>
        <TableCell className="text-right tabular-nums">{file.notes.length}</TableCell>
        {hasLabels && (
          <TableCell>
            <LabelMatch result={r} expected={file.expected} />
          </TableCell>
        )}
      </TableRow>
      {expanded && (
        <TableRow className="hover:bg-transparent">
          <TableCell
            colSpan={COLUMNS.length + (hasLabels ? 1 : 0)}
            className="whitespace-normal bg-fill"
          >
            <Diagnostics batchId={batchId} name={file.name} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

const capLabel = (cap: ConfidenceCap) => (cap === null ? "Any" : `At most ${cap.toFixed(1)}`);

type SelectFieldProps<T extends string> = {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
};

function SelectField<T extends string>({ label, value, options, onChange }: SelectFieldProps<T>) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        className="select"
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function ReviewControls({
  query,
  onChange,
}: {
  query: ReviewQuery;
  onChange: (next: ReviewQuery) => void;
}) {
  const set = (patch: Partial<ReviewQuery>) => onChange({ ...query, ...patch });
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <SelectField
        label="Confidence"
        value={query.maxConfidence === null ? "any" : String(query.maxConfidence)}
        options={CONFIDENCE_CAPS.map((c) => ({
          value: c === null ? "any" : String(c),
          label: capLabel(c),
        }))}
        onChange={(v) =>
          set({ maxConfidence: v === "any" ? null : (Number(v) as Exclude<ConfidenceCap, null>) })
        }
      />
      <SelectField<NoteFilter>
        label="Fusion notes"
        value={query.notes}
        options={NOTE_FILTERS.map((n) => ({ value: n, label: NOTE_LABELS[n] }))}
        onChange={(notes) => set({ notes })}
      />
      <SelectField<Sort>
        label="Order"
        value={query.sort}
        options={SORTS.map((s) => ({ value: s, label: SORT_LABELS[s] }))}
        onChange={(sort) => set({ sort })}
      />
    </div>
  );
}

/**
 * The results of one batch as a review queue. Confidence is a ranking signal, not a
 * probability, so the lowest-confidence and most-overridden files are where a reviewer
 * starts; `actions` sits beside the status chips (the exports, in the batch view).
 */
export function BatchResults({
  batchId,
  files,
  actions,
}: {
  batchId: string;
  files: FileWithResult[];
  actions?: ReactNode;
}) {
  const [query, setQuery] = useState<ReviewQuery>(DEFAULT_QUERY);
  const [expanded, setExpanded] = useState<string | null>(null);

  const hasLabels = files.some((f) => f.expected);
  const counts = statusCounts(files);
  const visible = reviewQueue(files, query);
  const width = COLUMNS.length + (hasLabels ? 1 : 0);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          {STATUS_FILTERS.map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={query.status === k}
              onClick={() => setQuery({ ...query, status: k })}
              className="chip"
            >
              {k[0].toUpperCase() + k.slice(1)} ({counts[k]})
            </button>
          ))}
        </div>
        {actions}
      </div>

      <ReviewControls query={query} onChange={setQuery} />

      <Block title={`results · ${visible.length} file${visible.length === 1 ? "" : "s"}`}>
        <Table>
          <TableHeader>
            <TableRow>
              {COLUMNS.map((h) => (
                <TableHead key={h} className={NUMERIC.has(h) ? "text-right" : undefined}>
                  {h}
                </TableHead>
              ))}
              {hasLabels && <TableHead>label</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((f) => (
              <ResultRow
                key={f.name}
                file={f}
                batchId={batchId}
                hasLabels={hasLabels}
                expanded={expanded === f.name}
                onToggle={() => setExpanded(expanded === f.name ? null : f.name)}
              />
            ))}
            {visible.length === 0 && (
              <TableRow>
                <TableCell colSpan={width} className="text-muted-foreground">
                  No file matches these filters.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Block>
    </>
  );
}
