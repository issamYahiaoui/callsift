// Upstream-failure taxonomy: retry classification for internal use, and a prose
// translator so users never see raw provider dumps. Pure — no platform imports.

// Turn upstream error dumps into one line a user can act on.
// Applied at PRESENTATION boundaries only (per-file error writes, API reads,
// exports) — internal code passes raw errors so retry classification still works.
export function friendlyError(raw: string): string {
  // Unwrap layered prefixes (Error:, NonRetryableError:, transient:) added by retry plumbing.
  const stripped = raw.replace(/^(?:\s*(?:Error|NonRetryableError|transient)\s*:\s*)+/i, "");
  // Already-translated messages pass through unchanged.
  if (
    /^(The analysis engine|Skipped:|Audio file|Analysis timed|Not a recognized|This file is not audio)/.test(
      stripped,
    )
  )
    return stripped;
  raw = stripped;
  if (isCapacityExhausted(raw)) {
    return "The speech-to-text service has used its daily allocation; this file was analysed from audio alone (no transcript cross-check). Results are still valid but less accurate — re-run after the allocation resets, or raise the plan limit.";
  }
  if (/budget/i.test(raw)) return "Skipped: processing budget for this period was reached.";
  // 429/quota is transient by nature — never blame the file for it.
  if (/gemini 429|rate.?limit|quota|resource.?exhausted/i.test(raw)) {
    return "The analysis engine was rate-limited; the file was retried and can be re-run.";
  }
  if (/not a recognized audio container|empty file|too small to be audio/i.test(raw)) {
    return `This file is not audio: ${raw}`;
  }
  if (/gemini 4\d\d|invalid_argument|unsupported/i.test(raw)) {
    return "The analysis engine rejected this audio (unsupported or malformed file).";
  }
  if (/gemini 5\d\d|internal|gemini empty/i.test(raw)) {
    return "The analysis engine could not decode this audio — the file is likely corrupt or truncated.";
  }
  if (/object missing/i.test(raw))
    return "Audio file was not found in storage (upload may have failed).";
  if (/timed out|timeout|aborted/i.test(raw)) return "Analysis timed out after multiple attempts.";
  if (/both engines failed/i.test(raw))
    return "Both analysis engines failed on this file after retries.";
  return raw.replace(/\s+/g, " ").slice(0, 200);
}

// Retryable upstream failures (rate limits, 5xx, network) — checked on RAW errors.
/**
 * A capacity limit that a retry cannot clear: Workers AI's free-tier DAILY neuron
 * allocation (AiError 4006). Unlike a per-minute rate limit it resets on a daily
 * boundary, so retrying inside a Workflow step burns attempts and wall time for a
 * call that is guaranteed to fail. Checked BEFORE isTransient, which would
 * otherwise match it on the word "allocation"/"quota".
 */
export function isCapacityExhausted(raw: string): boolean {
  return /\b4006\b|daily free allocation|free allocation of \d/i.test(raw);
}

export function isTransient(raw: string): boolean {
  if (isCapacityExhausted(raw)) return false;
  return /gemini 429|gemini 5\d\d|rate.?limit|quota|resource.?exhausted|timeout|timed out|aborted|network|fetch failed|internal|gemini empty/i.test(
    raw,
  );
}

// Errors whose files were already terminally marked by the step itself (skip outer markError).
export function isPreMarked(reason: string): boolean {
  return /budget:/i.test(reason);
}
