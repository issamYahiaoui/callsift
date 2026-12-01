"use client";

import { useRef, useState } from "react";
import { Check, FileAudio, FolderOpen, UploadCloud } from "lucide-react";
import { api } from "../lib/api";
import {
  ingestZip,
  ingestFolder,
  splitManifest,
  parseManifest,
  sniffEntries,
  uploadAll,
} from "../lib/upload";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Progress } from "../components/ui/progress";

const STEPS = ["Select files", "Review validation", "Upload & start"];

// Ink stepper: done and active circles are ink-filled (active carries a 4px
// ink-at-12% ring), pending is the page ground with a 2px #C9CDD4 border.
// Labels are DM Sans micro-labels.
function Stepper({ active }) {
  return (
    <ol className="flex flex-wrap items-center gap-2.5 text-sm">
      {STEPS.map((label, i) => {
        const state = i < active ? "done" : i === active ? "active" : "todo";
        return (
          <li key={label} className="flex items-center gap-2.5">
            <span
              className={
                state === "todo"
                  ? "grid size-8 place-items-center rounded-full border-2 border-line-strong text-xs font-medium text-ink-meta"
                  : `grid size-8 place-items-center rounded-full bg-ink text-xs font-medium text-background${state === "active" ? " ring-4 ring-ink/12" : ""}`
              }
            >
              {state === "done" ? <Check className="size-3.5" /> : i + 1}
            </span>
            <span
              className={`font-meta text-[13px] ${state === "todo" ? "text-ink-meta" : "font-medium text-ink"}`}
            >
              {label}
            </span>
            {i < STEPS.length - 1 && (
              <span className="mx-1 h-0.5 w-6 rounded-full bg-line" aria-hidden="true" />
            )}
          </li>
        );
      })}
    </ol>
  );
}

// The chrome stays untinted: findings sit on the #F7F8FA fill behind a
// hairline, and severity is carried by the heading colour plus the word.
function Findings({ title, items, tone }) {
  if (!items.length) return null;
  const toneClass = tone === "crit" ? "text-crit-foreground" : "text-warn-foreground";
  return (
    <details className="rounded-xl border border-line-subtle bg-fill px-4 py-2.5 text-sm">
      <summary className={`cursor-pointer font-medium ${toneClass}`}>
        {title} ({items.length})
      </summary>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
        {items.map((item, i) => (
          <li key={i}>
            {typeof item === "string"
              ? item
              : `${item.name || `line ${item.line}`}: ${item.reason}`}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function NewBatch() {
  const [step, setStep] = useState(0);
  const [entries, setEntries] = useState([]);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);
  const [batch, setBatch] = useState(null);
  const [notAudio, setNotAudio] = useState([]); // failed the magic-byte sniff; never offered
  const [progress, setProgress] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const zipRef = useRef(null);
  const folderRef = useRef(null);

  async function ingest(loader) {
    setError(null);
    setNotAudio([]);
    try {
      const found = await loader();
      if (found.nestedSkipped?.length) {
        setError(
          `${found.nestedSkipped.length} file(s) inside subfolders were skipped: ${found.nestedSkipped.slice(0, 3).join(", ")}`,
        );
      }
      const { manifestName, entry, audio, note: n } = splitManifest(found);
      if (!audio.length) return setError("No audio files found in the selection");
      // Check the first bytes here, before anything is offered: a text file in
      // .ogg clothing is reported at the validation step, not after an upload.
      const { audio: offered, notAudio: rejected } = await sniffEntries(audio);
      setNotAudio(rejected);
      if (!offered.length) {
        return setError(
          `None of the selected files are audio: ${rejected.map((r) => `${r.name} (${r.reason})`).join("; ")}`,
        );
      }
      setEntries(offered);
      setNote(n);
      const rows = manifestName ? await parseManifest(entry) : [];
      const res = await api("POST", "/api/batches", {
        manifest_name: manifestName,
        manifest_rows: rows,
        files: offered.map((e) => ({
          name: e.name,
          size: e.bytes ? e.bytes.length : e.fileObj.size,
        })),
        process_unmatched: true,
      });
      // The API answers { batch_id, validation }; everything downstream reads
      // batch.batchId. Normalize here so a missing id fails loudly, not as a
      // PUT to /api/batches/undefined/... ("No such batch" on every file).
      if (!res.batch_id) throw new Error("Server did not return a batch id");
      setBatch({ batchId: res.batch_id, validation: res.validation });
      setStep(1);
    } catch (err) {
      setError(err.message);
    }
  }

  async function upload() {
    setBusy(true);
    setStep(2);
    const accepted = new Set(batch.validation.accepted);
    const queue = entries.filter((e) => accepted.has(e.name));
    setProgress({ done: 0, failed: [], total: queue.length });
    const { failed } = await uploadAll(batch.batchId, queue, (done, failedSoFar, total) =>
      setProgress({ done, failed: failedSoFar, total }),
    );
    setProgress((p) => ({ ...p, failed, complete: true }));
    setBusy(false);
  }

  async function start() {
    setBusy(true);
    try {
      await api("POST", `/api/batches/${batch.batchId}/start`);
      location.hash = `#/b/${batch.batchId}`;
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  const v = batch?.validation;
  const pct = progress
    ? Math.round(((progress.done + progress.failed.length) / Math.max(1, progress.total)) * 100)
    : 0;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">New batch</CardTitle>
          <CardDescription>
            Analyze call recordings for emotional tone, background noise, audio quality, overlap and
            silences.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Stepper active={step} />

          <div
            className={`flex flex-col items-center gap-4 rounded-3xl border-2 border-dashed p-10 text-center transition-colors duration-200 ease-[cubic-bezier(.4,0,.2,1)] ${dragging ? "border-ink bg-fill" : "border-line bg-fill/60"}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files[0];
              if (file && /\.zip$/i.test(file.name)) ingest(() => ingestZip(file));
              else setError("Please drop a single .zip file (or use the folder picker)");
            }}
          >
            <span className="grid size-12 place-items-center rounded-full bg-ink text-background">
              <UploadCloud className="size-6" />
            </span>
            <div>
              <p className="font-medium">Drop a ZIP of call recordings here</p>
              <p className="text-sm text-muted-foreground">or choose an upload method below</p>
            </div>
            <div className="flex gap-2">
              <Button type="button" onClick={() => zipRef.current.click()}>
                <FileAudio /> Choose ZIP
              </Button>
              <Button type="button" variant="outline" onClick={() => folderRef.current.click()}>
                <FolderOpen /> Choose folder
              </Button>
            </div>
            <p className="max-w-xl text-xs text-muted-foreground">
              Audio: .ogg .opus .wav .mp3 .m4a .flac .webm (≤100MB each; ZIPs unpack in your
              browser). Manifest: CSV with columns name, result_json — result_json may be empty or
              omitted.
            </p>
            <input
              ref={zipRef}
              type="file"
              accept=".zip"
              hidden
              onChange={(e) => {
                const f = e.target.files[0];
                e.target.value = "";
                if (f) ingest(() => ingestZip(f));
              }}
            />
            <input
              ref={folderRef}
              type="file"
              webkitdirectory=""
              hidden
              onChange={(e) => {
                const fs = [...e.target.files];
                e.target.value = "";
                if (fs.length) ingest(async () => ingestFolder(fs));
              }}
            />
          </div>
          {error && (
            <p className="text-sm font-medium text-destructive" role="alert">
              {error}
            </p>
          )}
        </CardContent>
      </Card>

      {v && (
        <Card>
          <CardHeader>
            <CardTitle>Validation report</CardTitle>
            {note && <CardDescription>{note}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <Badge variant="good">accepted: {v.accepted.length}</Badge>
              <Badge variant={v.missing.length ? "crit" : "muted"}>
                missing files: {v.missing.length}
              </Badge>
              <Badge variant={v.unmatched.length ? "warn" : "muted"}>
                not in manifest: {v.unmatched.length}
              </Badge>
              <Badge variant={v.invalid_rows.length ? "warn" : "muted"}>
                invalid rows: {v.invalid_rows.length}
              </Badge>
              <Badge variant={notAudio.length ? "crit" : "muted"}>
                not audio: {notAudio.length}
              </Badge>
              <Badge variant={v.warnings.length ? "warn" : "muted"}>
                warnings: {v.warnings.length}
              </Badge>
            </div>
            <Findings
              title="Not audio — skipped before upload (a manifest row for one of these shows under missing)"
              items={notAudio}
              tone="crit"
            />
            <Findings
              title="Manifest rows with no uploaded file — cannot be processed"
              items={v.missing}
              tone="crit"
            />
            <Findings
              title="Audio files not in the manifest — analyzed as unlabeled"
              items={v.unmatched}
              tone="warn"
            />
            <Findings title="Invalid manifest rows" items={v.invalid_rows} tone="warn" />
            <Findings title="Warnings" items={v.warnings} tone="warn" />

            {!progress ? (
              <Button onClick={upload} disabled={busy}>
                <UploadCloud /> Upload {v.accepted.length} file{v.accepted.length === 1 ? "" : "s"}
              </Button>
            ) : (
              <div className="space-y-3">
                <Progress value={pct} />
                <p className="text-sm text-muted-foreground">
                  {progress.done} / {progress.total} uploaded
                  {progress.failed.length ? ` · ${progress.failed.length} failed` : ""}
                </p>
                {progress.complete && (
                  <>
                    {progress.failed.length > 0 ? (
                      <p className="text-sm font-medium text-destructive" role="alert">
                        {progress.failed.length} upload(s) failed —{" "}
                        {progress.failed.map((f) => `${f.name}: ${f.reason}`).join("; ")}. They will
                        be recorded as errors if you start now.
                      </p>
                    ) : (
                      <p className="text-sm font-medium text-good-foreground">
                        All files uploaded.
                      </p>
                    )}
                    <Button onClick={start} disabled={busy}>
                      Start processing
                    </Button>
                  </>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
