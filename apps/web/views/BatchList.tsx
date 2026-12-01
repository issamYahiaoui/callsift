"use client";

import { useCallback } from "react";
import { FolderUp, Inbox, Plus } from "lucide-react";
import type { BatchSummary } from "@callsift/core";
import { listBatches } from "../lib/api";
import { usePolling } from "../hooks/usePolling";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Skeleton } from "../components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { StatusPill } from "../components/Pills";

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
      <Card>
        <CardContent>
          <p className="text-sm font-medium text-destructive" role="alert">
            {error.message}
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle className="text-xl">Batches</CardTitle>
        <Button asChild>
          <a href="#/new">
            <Plus /> New batch
          </a>
        </Button>
      </CardHeader>
      <CardContent>
        {warning && (
          <p className="mb-3 text-sm text-warn-foreground" role="status">
            {warning}
          </p>
        )}

        {batches?.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-14 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-fill">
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
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Created</TableHead>
                <TableHead>Batch</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Done</TableHead>
                <TableHead className="text-right">Issues</TableHead>
                <TableHead className="text-right">Total</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!batches ? (
                <LoadingRows />
              ) : (
                batches.map((b) => (
                  <TableRow key={b.id}>
                    <TableCell className="font-meta text-ink-meta">
                      {relTime(b.createdAt)}
                    </TableCell>
                    <TableCell>
                      <a
                        href={`#/b/${b.id}`}
                        className="font-medium text-ink underline-offset-4 hover:underline"
                      >
                        {b.id}
                      </a>
                      {b.manifestName && (
                        <div className="font-meta text-xs text-ink-meta">{b.manifestName}</div>
                      )}
                    </TableCell>
                    <TableCell>
                      <StatusPill status={b.status} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{b.doneFiles}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {b.errorFiles > 0 ? (
                        <Badge variant="crit">{b.errorFiles}</Badge>
                      ) : (
                        <span className="text-ink-faint">0</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{b.totalFiles}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
