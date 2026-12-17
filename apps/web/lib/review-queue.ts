// The batch view's review queue: which files to show and in what order. Pure, so the
// table, its controls and the tests share one definition of "needs a look".
import type { FileWithResult } from "@callsift/core";

export const STATUS_FILTERS = ["all", "done", "issues"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

/** Upper bounds a reviewer can pick; `null` shows every confidence. */
export const CONFIDENCE_CAPS = [null, 0.9, 0.8, 0.7, 0.6, 0.5] as const;
export type ConfidenceCap = (typeof CONFIDENCE_CAPS)[number];

export const NOTE_FILTERS = ["any", "with", "without"] as const;
export type NoteFilter = (typeof NOTE_FILTERS)[number];

export const SORTS = ["upload", "confidence", "notes"] as const;
export type Sort = (typeof SORTS)[number];

export const SORT_LABELS: Record<Sort, string> = {
  upload: "Upload order",
  confidence: "Lowest confidence first",
  notes: "Most fusion notes first",
};

export const NOTE_LABELS: Record<NoteFilter, string> = {
  any: "Any",
  with: "With fusion notes",
  without: "Without fusion notes",
};

export type ReviewQuery = {
  status: StatusFilter;
  maxConfidence: ConfidenceCap;
  notes: NoteFilter;
  sort: Sort;
};

export const DEFAULT_QUERY: ReviewQuery = {
  status: "all",
  maxConfidence: null,
  notes: "any",
  sort: "upload",
};

const isIssue = (f: FileWithResult) => f.status === "error" || f.status === "skipped";

export function matchesStatus(f: FileWithResult, status: StatusFilter): boolean {
  if (status === "done") return f.status === "done";
  if (status === "issues") return isIssue(f);
  return true;
}

/**
 * Confidence and notes only exist for analysed files, so either filter, once set,
 * leaves out files without a result: a reviewer narrowing the queue wants verdicts.
 */
function matchesReview(f: FileWithResult, q: ReviewQuery): boolean {
  if (q.maxConfidence === null && q.notes === "any") return true;
  if (!f.result) return false;
  if (q.maxConfidence !== null && f.result.confidence > q.maxConfidence) return false;
  if (q.notes === "with") return f.notes.length > 0;
  if (q.notes === "without") return f.notes.length === 0;
  return true;
}

// Files without a result sort after every analysed file, whatever the key.
const confidenceKey = (f: FileWithResult) => f.result?.confidence ?? Number.POSITIVE_INFINITY;
const notesKey = (f: FileWithResult) => (f.result ? f.notes.length : -1);

const COMPARATORS: Record<Sort, (a: FileWithResult, b: FileWithResult) => number> = {
  upload: (a, b) => a.position - b.position,
  confidence: (a, b) => confidenceKey(a) - confidenceKey(b) || a.position - b.position,
  notes: (a, b) =>
    notesKey(b) - notesKey(a) || confidenceKey(a) - confidenceKey(b) || a.position - b.position,
};

/** The rows the batch table shows, filtered and ordered as the reviewer asked. */
export function reviewQueue(files: FileWithResult[], q: ReviewQuery): FileWithResult[] {
  return files
    .filter((f) => matchesStatus(f, q.status) && matchesReview(f, q))
    .sort(COMPARATORS[q.sort]);
}

export function statusCounts(files: FileWithResult[]): Record<StatusFilter, number> {
  return {
    all: files.length,
    done: files.filter((f) => f.status === "done").length,
    issues: files.filter(isIssue).length,
  };
}
