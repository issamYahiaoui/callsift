"use client";

import { useCallback } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  CheckCircle2,
  CircleDollarSign,
  Download,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { deleteBatch, exportUrls, getBatch, type BatchSnapshot } from "../lib/api";
import { errorMessage } from "../lib/utils";
import { usePolling } from "../hooks/usePolling";
import { Button } from "../components/ui/button";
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
import { StatusPill } from "../components/Pills";
import { BatchResults } from "./BatchResults";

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

export function BatchDetail({ id }: { id: string }) {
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
            <h1 className="text-[32px] [overflow-wrap:anywhere]">Batch {id}</h1>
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

      <BatchResults
        batchId={id}
        files={files}
        actions={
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
        }
      />
    </div>
  );
}
