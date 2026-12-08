"use client";

import { useCallback, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  CheckCircle2,
  ChevronRight,
  CircleDollarSign,
  Download,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import type { FileStatus, FileWithResult, Timings } from "@callsift/core";
import {
  deleteBatch,
  exportUrls,
  getBatch,
  getFileDiagnostics,
  type BatchSnapshot,
} from "../lib/api";
import { errorMessage } from "../lib/utils";
import { usePolling } from "../hooks/usePolling";
import { Button } from "../components/ui/button";
import { Block, CodeBlock, JsonBlock } from "../components/Blocks";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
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
];
// The expanded row spans the whole (scrolling) table; its panel stays within the visible
// part of the block: the viewport minus the page gutters, the block's padding and borders.
const DIAG_WIDTH = "calc(100vw - 2 * clamp(16px, 3vw, 40px) - 34px)";
const IN_FLIGHT = new Set<FileStatus>(["pending", "uploaded", "processing"]);

// Icon tiles are ink. The two that carry a real success/error reading keep the
// semantic hue; audio minutes and cost are neutral facts, so they stay ink.
type TileKey = "done" | "issues" | "audio" | "cost";

const TILES: { key: TileKey; label: string; icon: LucideIcon; cls: string }[] = [
  { key: "done", label: "analyzed", icon: CheckCircle2, cls: "bg-fill-2 text-ink" },
  { key: "issues", label: "issues", icon: AlertTriangle, cls: "bg-fill-2 text-ink" },
  { key: "audio", label: "audio minutes", icon: AudioLines, cls: "bg-ink text-background" },
  { key: "cost", label: "inference cost", icon: CircleDollarSign, cls: "bg-ink text-background" },
];

function StatTiles({ values }: { values: Record<TileKey, string | number> }) {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {TILES.map(({ key, label, icon: TileIcon, cls }) => (
        <div key={key} className="flex items-center gap-3 rounded-2xl bg-fill p-4">
          <span className={`grid size-9 shrink-0 place-items-center rounded-[10px] ${cls}`}>
            <TileIcon className="size-4.5" />
          </span>
          <div className="min-w-0">
            <div className="stat-digits truncate text-xl">{values[key]}</div>
            <div className="font-meta text-xs text-ink-meta">{label}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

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
        <TableCell className="tabular-nums">{r.confidence.toFixed(2)}</TableCell>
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

const FILTERS = ["all", "done", "issues"] as const;
type Filter = (typeof FILTERS)[number];

export function BatchDetail({ id }: { id: string }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);

  const fetcher = useCallback(() => getBatch(id), [id]);
  const isDone = useCallback(
    (d: BatchSnapshot) => d.batch.status !== "processing" && d.batch.status !== "created",
    [],
  );
  const { data, error, warning } = usePolling(fetcher, { isDone });

  async function remove() {
    try {
      await deleteBatch(id);
      location.hash = "#/";
    } catch (err) {
      alert(errorMessage(err));
    }
  }

  if (error) {
    return (
      <p className="state fail" role="alert">
        {error.message}
      </p>
    );
  }
  if (!data) return null;

  const { batch: b, files, usageToday: usage } = data;
  const exports = exportUrls(id);
  const done = files.filter((f) => f.status === "done").length;
  const issues = files.filter((f) => f.status === "error" || f.status === "skipped").length;
  const total = Math.max(1, b.totalFiles);
  const audioMin = (b.totalAudioSec ?? files.reduce((a, f) => a + (f.durationSec ?? 0), 0)) / 60;
  const hasLabels = files.some((f) => f.expected);
  const counts = { all: files.length, done, issues };
  const visible = files.filter((f) =>
    filter === "all"
      ? true
      : filter === "done"
        ? f.status === "done"
        : f.status === "error" || f.status === "skipped",
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="stack" style={{ gap: 12 }}>
          {/* The arrow, not its 44px hit area, sits on the page's left edge. */}
          <Button
            asChild
            variant="ghost"
            size="icon"
            aria-label="Back to batches"
            className="-ml-3.5"
          >
            <a href="#/">
              <ArrowLeft />
            </a>
          </Button>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-[32px]">Batch {id}</h1>
            <StatusPill status={b.status} />
          </div>
          <p className="meta">
            Today: {usage.audioMin} of {usage.dailyCapMin} audio-minute budget · results CSV is
            exactly name,result_json
          </p>
        </div>
        {b.status !== "processing" && (
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="outline" size="sm">
                <Trash2 /> Delete
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Delete this batch?</DialogTitle>
                <DialogDescription>
                  Audio files and results are permanently removed from storage. This cannot be
                  undone.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="outline">Cancel</Button>
                </DialogClose>
                <Button variant="destructive" onClick={remove}>
                  Delete batch
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>

      {warning && (
        <p className="text-sm text-ink" role="status">
          {warning}
        </p>
      )}

      <StatTiles
        values={{
          done,
          issues,
          audio: audioMin ? audioMin.toFixed(1) : "—",
          cost: b.totalCostUsd != null ? `$${b.totalCostUsd.toFixed(4)}` : "—",
        }}
      />

      <div>
        <div
          className="flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-fill-2"
          role="img"
          aria-label={`${done} analyzed, ${issues} issues, of ${b.totalFiles}`}
        >
          {done > 0 && (
            <div className="rounded-sm bg-ink" style={{ width: `${(done / total) * 100}%` }} />
          )}
          {issues > 0 && (
            <div
              className="rounded-sm bg-[repeating-linear-gradient(45deg,var(--ink-meta)_0_3px,transparent_3px_6px)]"
              style={{ width: `${(issues / total) * 100}%` }}
            />
          )}
        </div>
        <div className="font-meta mt-1.5 flex gap-4 text-xs text-ink-meta">
          <span>analyzed {done}</span>
          <span>issues {issues}</span>
          <span>remaining {Math.max(0, b.totalFiles - done - issues)}</span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          {FILTERS.map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={filter === k}
              onClick={() => setFilter(k)}
              className="chip"
            >
              {k[0].toUpperCase() + k.slice(1)} ({counts[k]})
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <Button asChild size="sm">
            <a href={exports.resultsCsv} download>
              <Download /> Results CSV
            </a>
          </Button>
          <Button asChild size="sm" variant="outline">
            <a href={exports.resultsJson} download>
              JSON
            </a>
          </Button>
          <Button asChild size="sm" variant="outline">
            <a href={exports.diagnosticsCsv} download>
              Diagnostics
            </a>
          </Button>
        </div>
      </div>

      <Block title={`results · ${visible.length} file${visible.length === 1 ? "" : "s"}`}>
        <Table>
          <TableHeader>
            <TableRow>
              {COLUMNS.map((h) => (
                <TableHead key={h}>{h}</TableHead>
              ))}
              {hasLabels && <TableHead>label</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((f) => (
              <ResultRow
                key={f.name}
                file={f}
                batchId={id}
                hasLabels={hasLabels}
                expanded={expanded === f.name}
                onToggle={() => setExpanded(expanded === f.name ? null : f.name)}
              />
            ))}
          </TableBody>
        </Table>
      </Block>
    </div>
  );
}
