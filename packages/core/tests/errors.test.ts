import { describe, expect, it } from "vitest";
import { friendlyError, isCapacityExhausted, isPreMarked, isTransient } from "../src/index";

describe("friendlyError", () => {
  it("maps gemini 5xx dumps to a decode-failure sentence", () => {
    const raw =
      'transient: both engines failed: gemini 500: { "error": { "code": 500, "message": "Internal error encountered." } }';
    expect(friendlyError(raw)).toMatch(/could not decode this audio/);
  });

  it("maps gemini 4xx to unsupported/malformed", () => {
    expect(friendlyError("gemini 400: INVALID_ARGUMENT")).toMatch(/rejected this audio/);
  });

  it("maps budget messages", () => {
    expect(friendlyError("budget: daily processing budget reached (500/500 min)")).toMatch(
      /budget/,
    );
  });

  it("unwraps retry-plumbing prefixes and passes friendly text through", () => {
    const wrapped =
      "Error: transient: The analysis engine could not decode this audio after 3 attempts — the file is likely corrupt or truncated.";
    expect(friendlyError(wrapped)).toBe(
      "The analysis engine could not decode this audio after 3 attempts — the file is likely corrupt or truncated.",
    );
  });

  it("collapses whitespace and truncates unknown errors", () => {
    const out = friendlyError("x\n\n" + "y".repeat(500));
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toMatch(/\n/);
  });
});

describe("isPreMarked", () => {
  it("recognizes budget-skip rejections", () => {
    expect(isPreMarked("NonRetryableError: budget: daily cap")).toBe(true);
    expect(isPreMarked("Error: transient: gemini 500")).toBe(false);
  });
});

describe("capacity exhaustion is not a transient error", () => {
  const DAILY_CAP =
    "whisper: AiError: 4006: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.";

  it("a daily allocation cap is NOT retried (a Workflow step cannot outwait a daily boundary)", () => {
    expect(isCapacityExhausted(DAILY_CAP)).toBe(true);
    expect(isTransient(DAILY_CAP)).toBe(false);
  });

  it("an ordinary rate limit still retries", () => {
    expect(isCapacityExhausted("gemini 429: rate limit exceeded")).toBe(false);
    expect(isTransient("gemini 429: rate limit exceeded")).toBe(true);
  });

  it("explains the degradation instead of naming neurons", () => {
    const msg = friendlyError(DAILY_CAP);
    expect(msg).toMatch(/daily allocation/i);
    expect(msg).toMatch(/audio alone/i);
    expect(msg).not.toMatch(/neuron|AiError|4006/i);
  });
});
