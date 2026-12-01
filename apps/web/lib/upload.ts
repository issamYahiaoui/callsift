// Batch ingest: ZIP (fflate) or folder picker -> manifest discovery + parse (papaparse)
// -> server validation -> concurrent upload queue -> start processing.
import { unzip, type Unzipped } from "fflate";
import Papa from "papaparse";
import { z } from "zod";
import { sniffAudioContainer, type ManifestRow } from "@callsift/core";
import { ApiError, uploadFile } from "./api";

/** One candidate file: unpacked from a ZIP (bytes in memory) or picked from a folder. */
export type Entry = { name: string; bytes: Uint8Array } | { name: string; fileObj: File };

/** Ingest output; a ZIP also reports entries it skipped because they sat in subfolders. */
export type Ingested = Entry[] & { nestedSkipped?: string[] };

/** A file refused before or during upload, with the reason shown to the user. */
export type Rejected = { name: string; reason: string };

const JUNK = /(^|\/)(__MACOSX|\.)/;

const normName = (s: string) => s.normalize("NFC").trim();

export async function ingestZip(file: File): Promise<Ingested> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const entries = await new Promise<Unzipped>((resolve, reject) => {
    unzip(buf, (err, data) => (err ? reject(err) : resolve(data)));
  });
  const names = Object.keys(entries).filter((n) => !n.endsWith("/") && !JUNK.test(n));
  // Strip a single wrapping root folder if every entry shares it.
  const roots = new Set(names.map((n) => n.split("/")[0]));
  const allNested = names.every((n) => n.includes("/"));
  const strip = roots.size === 1 && allNested ? `${[...roots][0]}/` : "";
  const out: Ingested = [];
  const nested: string[] = [];
  for (const n of names) {
    const base = normName(strip ? n.slice(strip.length) : n);
    if (!base) continue;
    if (base.includes("/")) {
      nested.push(base);
      continue;
    } // reported, not silently dropped
    out.push({ name: base, bytes: entries[n] });
  }
  if (nested.length) out.nestedSkipped = nested;
  return out;
}

/**
 * Magic-byte check on the first bytes of every audio entry, BEFORE anything is
 * offered to the server. The server sniffs again when it processes the bytes
 * (clients can lie), but catching a PDF-in-.ogg-clothing here means the user
 * learns at the validation step, not after an upload and a "Start".
 * Returns { audio: entries that look like audio, notAudio: [{ name, reason }] }.
 */
export async function sniffEntries(
  entries: Entry[],
): Promise<{ audio: Entry[]; notAudio: Rejected[] }> {
  const audio: Entry[] = [];
  const notAudio: Rejected[] = [];
  for (const e of entries) {
    const head =
      "bytes" in e
        ? e.bytes.subarray(0, 16)
        : new Uint8Array(await e.fileObj.slice(0, 16).arrayBuffer());
    const sniff = sniffAudioContainer(head);
    if (sniff.ok) audio.push(e);
    else notAudio.push({ name: e.name, reason: sniff.reason });
  }
  return { audio, notAudio };
}

export function ingestFolder(fileList: Iterable<File>): Entry[] {
  return [...fileList]
    .filter((f) => !JUNK.test(f.webkitRelativePath || f.name))
    .map((f) => ({ name: normName(f.name), fileObj: f }));
}

export type ManifestSplit =
  | { manifestName: null; entry?: undefined; audio: Entry[]; note: null }
  | { manifestName: string; entry: Entry; audio: Entry[]; note: string | null };

// Find the manifest among entries. Returns {manifestName, entry, audio, note}.
export function splitManifest(entries: Entry[]): ManifestSplit {
  const csvs = entries.filter((e) => /\.csv$/i.test(e.name));
  const audio = entries.filter((e) => !/\.csv$/i.test(e.name));
  if (csvs.length === 0) return { manifestName: null, audio, note: null };
  const chosen = csvs.find((e) => e.name.toLowerCase() === "labels.csv") ?? csvs[0];
  const note = csvs.length > 1 ? `Multiple CSV files found; using ${chosen.name}.` : null;
  return { manifestName: chosen.name, entry: chosen, audio, note };
}

/**
 * The manifest header, resolved to the original spelling of its columns. Matching is
 * case- and whitespace-insensitive; "name" is required, "result_json" is optional
 * (an unlabeled hidden test set omits it).
 */
const ManifestHeaderSchema = z.array(z.string()).transform((fields, ctx) => {
  const find = (col: string) => fields.find((f) => f.trim().toLowerCase() === col);
  const nameKey = find("name");
  if (nameKey === undefined) {
    ctx.addIssue({ code: "custom", message: 'Manifest CSV has no "name" column' });
    return z.NEVER;
  }
  return { nameKey, rjKey: find("result_json") ?? null };
});

/** A papaparse cell: a string, or undefined when a short row lacks that column. */
const Cell = z
  .string()
  .optional()
  .transform((v) => v ?? "");

export async function parseManifest(entry: Entry): Promise<ManifestRow[]> {
  const text = await entryText(entry);
  // BOM, then normalize line endings. A labels.csv saved on Windows is CRLF; a manifest
  // hand-edited or re-saved by a different tool can end up MIXED, which papaparse
  // rejects as malformed quoting — a confusing failure for a file that is fine.
  const clean = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const parsed = Papa.parse<Record<string, unknown>>(clean, {
    header: true,
    skipEmptyLines: "greedy",
  });
  // A misdetected delimiter or unclosed quote yields mangled rows that would surface
  // downstream as phantom "missing file" entries — fail loudly instead.
  // UndetectableDelimiter is NOT a malformation: it fires whenever the header has no
  // delimiter to detect — i.e. a one-column manifest. The manifest format allows exactly that for
  // an unlabeled hidden test set ("result_json may be empty or omitted"), and papaparse
  // still parses it correctly with its "," default. Tab-, pipe- and semicolon-delimited
  // files are auto-detected and parse correctly; a delimiter papaparse cannot detect
  // leaves the whole header as one field, so it is still rejected below with a clear
  // "no name column" error rather than producing phantom rows.
  const fatal = (parsed.errors ?? []).filter(
    (e) => (e.type === "Delimiter" && e.code !== "UndetectableDelimiter") || e.type === "Quotes",
  );
  if (fatal.length) throw new Error(`${fatal[0].message} (row ${fatal[0].row ?? "?"})`);
  const header = ManifestHeaderSchema.safeParse(parsed.meta.fields ?? []);
  if (!header.success) throw new Error(header.error.issues[0].message);
  const { nameKey, rjKey } = header.data;
  const RowSchema = z
    .object({ [nameKey]: Cell, ...(rjKey ? { [rjKey]: Cell } : {}) })
    .transform((row): ManifestRow => ({
      name: normName(row[nameKey]),
      result_json: rjKey ? row[rjKey] : "",
    }));
  return parsed.data
    .map((row, i) => {
      const r = RowSchema.safeParse(row);
      if (!r.success) throw new Error(`Manifest row ${i + 1} is malformed`);
      return r.data;
    })
    .filter((r) => r.name !== "");
}

async function entryText(entry: Entry): Promise<string> {
  if ("bytes" in entry) return new TextDecoder().decode(entry.bytes);
  return entry.fileObj.text();
}

export async function entryBlob(entry: Entry): Promise<Blob> {
  // fflate hands back plain ArrayBuffer-backed arrays; the cast only narrows
  // ArrayBufferLike (which also admits SharedArrayBuffer) for the Blob constructor.
  if ("bytes" in entry) return new Blob([entry.bytes as Uint8Array<ArrayBuffer>]);
  return entry.fileObj;
}

export type UploadProgress = (done: number, failed: Rejected[], total: number) => void;

// Upload queue: concurrency 4, 3 retries with backoff. onProgress(done, failed, total).
export async function uploadAll(
  batchId: string,
  entries: Entry[],
  onProgress: UploadProgress,
): Promise<{ done: number; failed: Rejected[] }> {
  const queue = [...entries];
  const failed: Rejected[] = [];
  let done = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const e = queue.shift();
      if (!e) break;
      let ok = false;
      let lastError = "upload failed";
      for (const delay of [0, 500, 2000, 8000]) {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        try {
          const blob = await entryBlob(e);
          await uploadFile(batchId, e.name, blob);
          ok = true;
          break;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          if (err instanceof ApiError && err.status < 500 && err.status !== 429) break; // permanent
        }
      }
      if (ok) done++;
      else failed.push({ name: e.name, reason: lastError });
      onProgress(done, failed, entries.length);
    }
  });
  await Promise.all(workers);
  return { done, failed };
}
