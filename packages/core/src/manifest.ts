// Manifest validation: pure decision logic over rows + offered files.
// The user sees this report BEFORE anything uploads or spends.
export type ManifestRow = { name: string; result_json: string };
export type FileEntry = { name: string; size: number };

export type ValidationReport = {
  accepted: string[];
  missing: string[]; // manifest row with no uploaded file
  unmatched: string[]; // audio file with no manifest row
  invalid_rows: { line: number; name: string; reason: string }[];
  warnings: { name: string; reason: string }[];
};

export type AcceptedFile = { name: string; size: number; expectedJson: string | null };

const SUPPORTED_EXT = new Set(["ogg", "opus", "wav", "mp3", "m4a", "aac", "flac", "webm"]);

/** macOS ZIPs store NFD; CSVs are typically NFC — normalize both sides or names "vanish". */
export const normalizeName = (s: string) => s.normalize("NFC").trim();

export function validateManifest(
  rows: ManifestRow[],
  files: FileEntry[],
  opts: { processUnmatched: boolean; maxFileBytes: number },
): { report: ValidationReport; accepted: AcceptedFile[] } {
  const invalid_rows: ValidationReport["invalid_rows"] = [];
  const manifest = new Map<string, string>();

  rows.forEach((row, i) => {
    const line = i + 2; // header is line 1
    const name = normalizeName(row.name ?? "");
    if (!name) return void invalid_rows.push({ line, name: "", reason: "blank name" });
    if (manifest.has(name)) {
      return void invalid_rows.push({
        line,
        name,
        reason: "duplicate name (first occurrence kept)",
      });
    }
    const label = (row.result_json ?? "").trim();
    if (label !== "" && !isJson(label)) {
      invalid_rows.push({
        line,
        name,
        reason: "result_json is not valid JSON (label ignored; file still processed)",
      });
      return void manifest.set(name, "");
    }
    manifest.set(name, label);
  });

  // Offered files must be deduped too: the folder picker flattens to basenames, so the
  // same filename in two subfolders would collide on UNIQUE(batch_id, name) and on the
  // storage key. Report it instead of failing the whole batch with a 500.
  const warnings: ValidationReport["warnings"] = [];
  const offered: FileEntry[] = [];
  const seenFiles = new Set<string>();
  for (const f of files) {
    const name = normalizeName(f.name);
    if (seenFiles.has(name)) {
      warnings.push({
        name,
        reason: "duplicate file name in upload — only the first copy is processed",
      });
      continue;
    }
    seenFiles.add(name);
    offered.push({ name, size: Number(f.size) || 0 });
  }
  const offeredNames = new Set(offered.map((f) => f.name));
  const accepted: AcceptedFile[] = [];

  for (const f of offered) {
    const ext = f.name.toLowerCase().split(".").pop() ?? "";
    if (f.size === 0) {
      warnings.push({ name: f.name, reason: "zero-byte file — rejected" });
      continue;
    }
    if (f.size > opts.maxFileBytes) {
      warnings.push({ name: f.name, reason: "over 100MB — rejected" });
      continue;
    }
    // Unknown extensions are still attempted: the container sniff is the real gate.
    if (!SUPPORTED_EXT.has(ext))
      warnings.push({
        name: f.name,
        reason: `unrecognized extension .${ext} — will attempt processing`,
      });
    if (!manifest.has(f.name) && !opts.processUnmatched) continue;
    accepted.push({ name: f.name, size: f.size, expectedJson: manifest.get(f.name) || null });
  }

  return {
    report: {
      accepted: accepted.map((f) => f.name),
      missing: [...manifest.keys()].filter((n) => !offeredNames.has(n)),
      unmatched: offered.map((f) => f.name).filter((n) => !manifest.has(n)),
      invalid_rows,
      warnings,
    },
    accepted,
  };
}

function isJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}
