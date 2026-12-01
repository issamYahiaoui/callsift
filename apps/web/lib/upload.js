// Batch ingest: ZIP (fflate) or folder picker -> manifest discovery + parse (papaparse)
// -> server validation -> concurrent upload queue -> start processing.
import { unzip } from "fflate";
import Papa from "papaparse";
import { sniffAudioContainer } from "@callsift/core";
import { api } from "./api.js";

const JUNK = /(^|\/)(__MACOSX|\.)/;

const normName = (s) => s.normalize("NFC").trim();

export async function ingestZip(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const entries = await new Promise((resolve, reject) => {
    unzip(buf, (err, data) => (err ? reject(err) : resolve(data)));
  });
  let names = Object.keys(entries).filter((n) => !n.endsWith("/") && !JUNK.test(n));
  // Strip a single wrapping root folder if every entry shares it.
  const roots = new Set(names.map((n) => n.split("/")[0]));
  const allNested = names.every((n) => n.includes("/"));
  const strip = roots.size === 1 && allNested ? `${[...roots][0]}/` : "";
  const out = [];
  const nested = [];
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
export async function sniffEntries(entries) {
  const audio = [];
  const notAudio = [];
  for (const e of entries) {
    const head = e.bytes
      ? e.bytes.subarray(0, 16)
      : new Uint8Array(await e.fileObj.slice(0, 16).arrayBuffer());
    const sniff = sniffAudioContainer(head);
    if (sniff.ok) audio.push(e);
    else notAudio.push({ name: e.name, reason: sniff.reason });
  }
  return { audio, notAudio };
}

export function ingestFolder(fileList) {
  return [...fileList]
    .filter((f) => !JUNK.test(f.webkitRelativePath || f.name))
    .map((f) => ({ name: normName(f.name), fileObj: f }));
}

// Find + parse the manifest among entries. Returns {manifestName, rows, audio, note}.
export function splitManifest(entries) {
  const csvs = entries.filter((e) => /\.csv$/i.test(e.name));
  const audio = entries.filter((e) => !/\.csv$/i.test(e.name));
  if (csvs.length === 0) return { manifestName: null, audio, note: null };
  const chosen = csvs.find((e) => e.name.toLowerCase() === "labels.csv") ?? csvs[0];
  const note = csvs.length > 1 ? `Multiple CSV files found; using ${chosen.name}.` : null;
  return { manifestName: chosen.name, entry: chosen, audio, note };
}

export async function parseManifest(entry) {
  const text = await entryText(entry);
  // BOM, then normalize line endings. A labels.csv saved on Windows is CRLF; a manifest
  // hand-edited or re-saved by a different tool can end up MIXED, which papaparse
  // rejects as malformed quoting — a confusing failure for a file that is fine.
  const clean = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const parsed = Papa.parse(clean, { header: true, skipEmptyLines: "greedy" });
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
  const fields = (parsed.meta.fields ?? []).map((f) => f.trim().toLowerCase());
  const nameKey = parsed.meta.fields?.[fields.indexOf("name")];
  if (!nameKey) throw new Error('Manifest CSV has no "name" column');
  const rjKey = fields.includes("result_json")
    ? parsed.meta.fields[fields.indexOf("result_json")]
    : null;
  return parsed.data
    .map((row) => ({
      name: normName(String(row[nameKey] ?? "")),
      result_json: rjKey ? String(row[rjKey] ?? "") : "",
    }))
    .filter((r) => r.name !== "");
}

async function entryText(entry) {
  if (entry.bytes) return new TextDecoder().decode(entry.bytes);
  return entry.fileObj.text();
}

export async function entryBlob(entry) {
  if (entry.bytes) return new Blob([entry.bytes]);
  return entry.fileObj;
}

// Upload queue: concurrency 4, 3 retries with backoff. onProgress(done, failed, total).
export async function uploadAll(batchId, entries, onProgress) {
  const queue = [...entries];
  const failed = [];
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
          await api("PUT", `/api/batches/${batchId}/files/${encodeURIComponent(e.name)}`, blob);
          ok = true;
          break;
        } catch (err) {
          lastError = err.message ?? String(err);
          if (err.status && err.status < 500 && err.status !== 429) break; // permanent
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
