import { describe, expect, it } from "vitest";
import { toCsv, toDiagnosticsCsv, toResultsJson } from "../src/index";
import type { FileWithResult } from "../src/index";
import type { AnalysisResult } from "../src/index";

const result: AnalysisResult = {
  emotional_tone: "frustrated",
  emotional_intensity: "medium",
  background_noise_present: true,
  background_noise_type: "music",
  background_noise_severity: "low",
  audio_quality: "clear",
  speaker_overlap_present: true,
  long_silence_present: false,
  confidence: 0.66,
};

const done: FileWithResult = {
  name: "sample_a.ogg",
  status: "done",
  errorStage: null,
  errorMessage: null,
  durationSec: 42.5,
  position: 0,
  result,
  expected: null,
  totalMs: 5120,
  costUsd: 0.0017,
  tiebreakUsed: false,
  notes: [],
};

const failed: FileWithResult = {
  ...done,
  name: "corrupt.ogg",
  status: "error",
  result: null,
  errorStage: "analyze",
  errorMessage: "The analysis engine could not decode this audio.",
  costUsd: null,
  totalMs: null,
};

describe("toCsv — the scored artifact", () => {
  it("emits exactly name,result_json", () => {
    const [header] = toCsv([done]).split("\r\n");
    expect(header).toBe("name,result_json");
  });

  it("quotes JSON as RFC 4180 CSV (doubled inner quotes)", () => {
    expect(toCsv([done])).toContain('"{""emotional_tone"":""frustrated""');
  });

  it("keeps failed files as rows with an empty result", () => {
    const rows = toCsv([done, failed]).trim().split("\r\n");
    expect(rows).toHaveLength(3); // header + 2
    expect(rows[2]).toBe("corrupt.ogg,");
  });
});

describe("toDiagnosticsCsv", () => {
  it("escapes formula-injection in attacker-controlled names", () => {
    const evil = { ...done, name: "=HYPERLINK(1)" };
    expect(toDiagnosticsCsv([evil])).toContain("'=HYPERLINK(1)");
  });

  it("carries timings and cost", () => {
    const out = toDiagnosticsCsv([done]);
    expect(out).toContain("5120");
    expect(out).toContain("0.001700");
  });
});

describe("toResultsJson", () => {
  it("returns results for successes and errors for failures", () => {
    const out = toResultsJson([done, failed]);
    expect(out[0]).toEqual({ name: "sample_a.ogg", result });
    expect(out[1]).toMatchObject({
      name: "corrupt.ogg",
      error: expect.stringMatching(/could not decode/),
    });
  });
});
