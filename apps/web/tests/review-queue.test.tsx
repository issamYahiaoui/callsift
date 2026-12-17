// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { AnalysisResult, FileWithResult } from "@callsift/core";
import { DEFAULT_QUERY, reviewQueue, statusCounts } from "../lib/review-queue";
import { BatchResults } from "../views/BatchResults";

const result = (confidence: number): AnalysisResult => ({
  emotional_tone: "neutral",
  emotional_intensity: "low",
  background_noise_present: false,
  background_noise_type: "",
  background_noise_severity: "none",
  audio_quality: "clear",
  speaker_overlap_present: false,
  long_silence_present: false,
  confidence,
});

const file = (
  name: string,
  position: number,
  confidence: number | null,
  notes: string[] = [],
  status: FileWithResult["status"] = confidence === null ? "error" : "done",
): FileWithResult => ({
  name,
  status,
  errorStage: confidence === null ? "analyze" : null,
  errorMessage: confidence === null ? "could not decode" : null,
  durationSec: 30,
  position,
  result: confidence === null ? null : result(confidence),
  expected: null,
  totalMs: 1000,
  costUsd: 0.001,
  tiebreakUsed: false,
  notes,
});

// Upload order: a, b, c, d, e. Confidence and notes are chosen so every ordering differs.
const FILES = [
  file("a.ogg", 0, 0.92),
  file("b.ogg", 1, 0.55, ['secondary flip: audio "neutral" -> agreed "frustrated"']),
  file("c.ogg", 2, null),
  file("d.ogg", 3, 0.71, ["quality veto: downgraded impairment claim", "tiebreak used"]),
  file("e.ogg", 4, 0.55),
];

const names = (files: FileWithResult[]) => files.map((f) => f.name);

describe("reviewQueue", () => {
  it("keeps upload order and every file by default", () => {
    expect(names(reviewQueue(FILES, DEFAULT_QUERY))).toEqual([
      "a.ogg",
      "b.ogg",
      "c.ogg",
      "d.ogg",
      "e.ogg",
    ]);
  });

  it("sorts lowest confidence first, ties by upload order, unanalysed files last", () => {
    const q = { ...DEFAULT_QUERY, sort: "confidence" as const };
    expect(names(reviewQueue(FILES, q))).toEqual(["b.ogg", "e.ogg", "d.ogg", "a.ogg", "c.ogg"]);
  });

  it("sorts most fusion notes first, then lowest confidence", () => {
    const q = { ...DEFAULT_QUERY, sort: "notes" as const };
    expect(names(reviewQueue(FILES, q))).toEqual(["d.ogg", "b.ogg", "e.ogg", "a.ogg", "c.ogg"]);
  });

  it("filters by a confidence cap, inclusive, and drops files without a result", () => {
    expect(names(reviewQueue(FILES, { ...DEFAULT_QUERY, maxConfidence: 0.7 }))).toEqual([
      "b.ogg",
      "e.ogg",
    ]);
    expect(names(reviewQueue(FILES, { ...DEFAULT_QUERY, maxConfidence: 0.5 }))).toEqual([]);
  });

  it("filters by fusion notes", () => {
    expect(names(reviewQueue(FILES, { ...DEFAULT_QUERY, notes: "with" }))).toEqual([
      "b.ogg",
      "d.ogg",
    ]);
    expect(names(reviewQueue(FILES, { ...DEFAULT_QUERY, notes: "without" }))).toEqual([
      "a.ogg",
      "e.ogg",
    ]);
  });

  it("combines the status chip with the review filters", () => {
    expect(names(reviewQueue(FILES, { ...DEFAULT_QUERY, status: "issues" }))).toEqual(["c.ogg"]);
    expect(
      names(reviewQueue(FILES, { ...DEFAULT_QUERY, status: "issues", notes: "with" })),
    ).toEqual([]);
    expect(statusCounts(FILES)).toEqual({ all: 5, done: 4, issues: 1 });
  });

  it("does not reorder its input", () => {
    const copy = [...FILES];
    reviewQueue(copy, { ...DEFAULT_QUERY, sort: "confidence" });
    expect(names(copy)).toEqual(names(FILES));
  });
});

describe("<BatchResults>", () => {
  afterEach(cleanup);

  /** File names in the order the table shows them. */
  const rows = () =>
    within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1)
      .map((r) => within(r).getAllByRole("cell")[0]?.textContent ?? "");

  it("shows every file in upload order with its fusion-note count", () => {
    render(<BatchResults batchId="b1" files={FILES} />);
    expect(rows()).toEqual(["a.ogg", "b.ogg", "c.ogg", "d.ogg", "e.ogg"]);
    expect(screen.getByRole("columnheader", { name: "notes" })).toBeTruthy();
    const d = screen.getAllByRole("row").find((r) => r.textContent?.startsWith("d.ogg"));
    expect(within(d!).getAllByRole("cell").at(-1)?.textContent).toBe("2");
    expect(screen.getByText("results · 5 files")).toBeTruthy();
  });

  it("reorders by confidence and by fusion notes", () => {
    render(<BatchResults batchId="b1" files={FILES} />);
    const order = screen.getByLabelText("Order");
    fireEvent.change(order, { target: { value: "confidence" } });
    expect(rows()).toEqual(["b.ogg", "e.ogg", "d.ogg", "a.ogg", "c.ogg"]);
    fireEvent.change(order, { target: { value: "notes" } });
    expect(rows()).toEqual(["d.ogg", "b.ogg", "e.ogg", "a.ogg", "c.ogg"]);
  });

  it("filters by confidence and fusion notes, and says when nothing matches", () => {
    render(<BatchResults batchId="b1" files={FILES} />);
    fireEvent.change(screen.getByLabelText("Confidence"), { target: { value: "0.7" } });
    expect(rows()).toEqual(["b.ogg", "e.ogg"]);
    fireEvent.change(screen.getByLabelText("Fusion notes"), { target: { value: "with" } });
    expect(rows()).toEqual(["b.ogg"]);
    expect(screen.getByText("results · 1 file")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Issues (1)" }));
    expect(rows()).toEqual(["No file matches these filters."]);
  });
});
