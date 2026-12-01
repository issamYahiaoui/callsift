import { describe, expect, it } from "vitest";
import { normalizeName, validateManifest } from "../src/index";

const opts = { processUnmatched: true, maxFileBytes: 100 * 1024 * 1024 };
const file = (name: string, size = 1000) => ({ name, size });
const row = (name: string, result_json = "") => ({ name, result_json });

describe("validateManifest", () => {
  it("accepts a clean batch with no findings", () => {
    const { report, accepted } = validateManifest(
      [row("a.ogg"), row("b.ogg")],
      [file("a.ogg"), file("b.ogg")],
      opts,
    );
    expect(accepted).toHaveLength(2);
    expect(report.missing).toEqual([]);
    expect(report.unmatched).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("reports a manifest row with no uploaded file", () => {
    const { report } = validateManifest([row("a.ogg"), row("ghost.ogg")], [file("a.ogg")], opts);
    expect(report.missing).toEqual(["ghost.ogg"]);
  });

  it("reports an audio file absent from the manifest but still processes it", () => {
    const { report, accepted } = validateManifest(
      [row("a.ogg")],
      [file("a.ogg"), file("extra.ogg")],
      opts,
    );
    expect(report.unmatched).toEqual(["extra.ogg"]);
    expect(accepted.map((f) => f.name)).toContain("extra.ogg");
  });

  it("skips unmatched files when the caller opts out", () => {
    const { accepted } = validateManifest([row("a.ogg")], [file("a.ogg"), file("extra.ogg")], {
      ...opts,
      processUnmatched: false,
    });
    expect(accepted.map((f) => f.name)).toEqual(["a.ogg"]);
  });

  it("treats a name-only manifest as valid (result_json is optional)", () => {
    const { report, accepted } = validateManifest(
      [{ name: "a.ogg" } as never],
      [file("a.ogg")],
      opts,
    );
    expect(report.invalid_rows).toEqual([]);
    expect(accepted[0].expectedJson).toBeNull();
  });

  it("keeps the file but drops the label when result_json is malformed", () => {
    const { report, accepted } = validateManifest(
      [row("a.ogg", "{not json")],
      [file("a.ogg")],
      opts,
    );
    expect(report.invalid_rows[0].reason).toMatch(/not valid JSON/);
    expect(accepted).toHaveLength(1);
    expect(accepted[0].expectedJson).toBeNull();
  });

  it("flags duplicate rows and keeps the first", () => {
    const { report } = validateManifest(
      [row("a.ogg", '{"x":1}'), row("a.ogg")],
      [file("a.ogg")],
      opts,
    );
    expect(report.invalid_rows[0].reason).toMatch(/duplicate/);
    expect(report.invalid_rows[0].line).toBe(3); // header is line 1
  });

  it("rejects zero-byte and oversized files with reasons", () => {
    const { report, accepted } = validateManifest(
      [],
      [file("empty.ogg", 0), file("huge.ogg", 200 * 1024 * 1024)],
      opts,
    );
    expect(accepted).toHaveLength(0);
    expect(report.warnings.map((w) => w.reason)).toEqual([
      expect.stringMatching(/zero-byte/),
      expect.stringMatching(/over 100MB/),
    ]);
  });

  it("warns on an unknown extension but still attempts it (the sniff is the real gate)", () => {
    const { report, accepted } = validateManifest([], [file("notes.txt")], opts);
    expect(report.warnings[0].reason).toMatch(/unrecognized extension/);
    expect(accepted.map((f) => f.name)).toEqual(["notes.txt"]);
  });

  it("matches NFD filenames from macOS ZIPs against NFC manifest rows", () => {
    const nfc = "café.ogg".normalize("NFC");
    const nfd = "café.ogg".normalize("NFD");
    expect(nfc).not.toBe(nfd); // precondition: the raw bytes really do differ
    const { report, accepted } = validateManifest([row(nfc)], [file(nfd)], opts);
    expect(report.missing).toEqual([]);
    expect(report.unmatched).toEqual([]);
    expect(accepted).toHaveLength(1);
  });
});

describe("normalizeName", () => {
  it("trims and normalizes to NFC", () => {
    expect(normalizeName("  a.ogg ")).toBe("a.ogg");
    expect(normalizeName("café.ogg".normalize("NFD"))).toBe("café.ogg".normalize("NFC"));
  });
});
