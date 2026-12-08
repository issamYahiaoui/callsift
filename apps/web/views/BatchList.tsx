"use client";

import { useCallback } from "react";
import { FolderUp, Inbox, Plus } from "lucide-react";
import type { BatchSummary } from "@callsift/core";
import { listBatches } from "../lib/api";
import { usePolling } from "../hooks/usePolling";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { Table, TableBody, TableCell, TableHeader, TableRow } from "../components/ui/table";
import { StatusPill } from "../components/Pills";
import { Block, SortHead, useSort } from "../components/Blocks";

function relTime(utc: string) {
  const t = Date.parse(`${utc.replace(" ", "T")}Z`);
  if (Number.isNaN(t)) return utc;
  const secs = Math.max(0, (Date.now() - t) / 1000);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`;
  return new Date(t).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const LoadingRows = () =>
  Array.from({ length: 4 }, (_, i) => (
    <TableRow key={i}>
      {Array.from({ length: 6 }, (_, j) => (
        <TableCell key={j}>
          <Skeleton className="h-4 w-full max-w-32" />
        </TableCell>
      ))}
    </TableRow>
  ));

export function BatchList() {
  const fetcher = useCallback(() => listBatches(), []);
  const isDone = useCallback(
    (rows: BatchSummary[]) =>
      !rows.some((b) => b.status === "processing" || b.status === "created"),
    [],
  );
  const { data: batches, error, warning } = usePolling(fetcher, { isDone });

  if (error) {
    return (
      <p className="state fail" role="alert">
        {error.message}
      </p>
    );
  }

  return (
    <section className="stack" style={{ gap: 24 }}>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-[32px]">Batches</h1>
        <Button asChild>
          <a href="#/new">
            <Plus /> New batch
          </a>
        </Button>
      </div>

      {warning && (
        <p className="state warn" role="status">
          {warning}
        </p>
      )}

      {batches?.length === 0 ? (
        <div className="card flex flex-col items-center gap-3 py-14 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-fill-2">
            <Inbox className="size-6 text-ink-meta" />
          </span>
          <div>
            <p className="font-medium">No batches yet</p>
            <p className="text-sm text-muted-foreground">
              Upload a ZIP or folder of call recordings plus a CSV manifest.
            </p>
          </div>
          <Button asChild variant="outline">
            <a href="#/new">
              <FolderUp /> Upload your first batch
            </a>
          </Button>
        </div>
      ) : (
        <BatchTable batches={batches} />
      )}
    </section>
  );
}

const HEADS = ["Created", "Batch", "Status", "Done", "Issues", "Total"];
const NUMERIC = new Set([3, 4, 5]);

function cellText(b: BatchSummary, column: number): string {
  return [b.createdAt, b.id, b.status, b.doneFiles, b.errorFiles, b.totalFiles][column].toString();
}

function BatchTable({ batches }: { batches: BatchSummary[] | null }) {
  const { sorted, head } = useSort(batches ?? [], cellText);
  const count = batches ? `${batches.length} batch${batches.length === 1 ? "" : "es"}` : "loading";

  return (
    <Block title={`batches · ${count}`}>
      <Table>
        <caption className="sr">Batches, newest first</caption>
        <TableHeader>
          <TableRow>
            {HEADS.map((h, i) => (
              <SortHead key={h} {...head(i)} className={NUMERIC.has(i) ? "num" : undefined}>
                {h}
              </SortHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {!batches ? (
            <LoadingRows />
          ) : (
            sorted.map((b) => (
              <TableRow key={b.id}>
                <TableCell className="text-ink-meta">{relTime(b.createdAt)}</TableCell>
                <TableCell>
                  <a href={`#/b/${b.id}`} className="font-medium">
                    {b.id}
                  </a>
                  {b.manifestName && <div className="meta">{b.manifestName}</div>}
                </TableCell>
                <TableCell>
                  <StatusPill status={b.status} />
                </TableCell>
                <TableCell className="num">{b.doneFiles}</TableCell>
                <TableCell className="num">
                  {b.errorFiles > 0 ? (
                    <Badge variant="crit">{b.errorFiles}</Badge>
                  ) : (
                    <span className="text-ink-meta">0</span>
                  )}
                </TableCell>
                <TableCell className="num">{b.totalFiles}</TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </Block>
  );
}
