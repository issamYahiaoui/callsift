import { describe, expect, it } from "vitest";
import { sniffAudioContainer } from "../src/index";
import { isTransient, friendlyError } from "../src/index";

const bytes = (...xs: (string | number[])[]) => {
  const out: number[] = [];
  for (const x of xs) {
    if (typeof x === "string") out.push(...[...x].map((c) => c.charCodeAt(0)));
    else out.push(...x);
  }
  while (out.length < 16) out.push(0);
  return new Uint8Array(out);
};

describe("sniffAudioContainer", () => {
  it("accepts every supported container", () => {
    expect(sniffAudioContainer(bytes("OggS")).ok).toBe(true);
    expect(sniffAudioContainer(bytes("RIFF", [0, 0, 0, 0], "WAVE")).ok).toBe(true);
    expect(sniffAudioContainer(bytes("ID3")).ok).toBe(true);
    expect(sniffAudioContainer(bytes([0xff, 0xfb, 0x90])).ok).toBe(true); // raw MPEG frame
    expect(sniffAudioContainer(bytes("fLaC")).ok).toBe(true);
    expect(sniffAudioContainer(bytes([0x1a, 0x45, 0xdf, 0xa3])).ok).toBe(true); // EBML/webm
    expect(sniffAudioContainer(bytes([0, 0, 0, 0x20], "ftypM4A ")).ok).toBe(true);
  });

  it("rejects a PDF instead of letting it become a fabricated call analysis", () => {
    const s = sniffAudioContainer(bytes("%PDF-1.7"));
    expect(s.ok).toBe(false);
    if (!s.ok) expect(s.reason).toMatch(/not a recognized audio container/);
  });

  it("rejects empty and tiny files", () => {
    expect(sniffAudioContainer(new Uint8Array(0)).ok).toBe(false);
    expect(sniffAudioContainer(new Uint8Array([1, 2, 3]).slice(0, 3)).ok).toBe(false);
  });

  it("rejects text files", () => {
    expect(sniffAudioContainer(bytes("name,result_json\r\n")).ok).toBe(false);
  });
});

describe("transient classification (429 must never be 'malformed file')", () => {
  it("429/quota is transient", () => {
    expect(isTransient('gemini 429: {"error":{"status":"RESOURCE_EXHAUSTED"}}')).toBe(true);
    expect(isTransient("rate limit exceeded")).toBe(true);
  });

  it("400 is permanent", () => {
    expect(isTransient("gemini 400: INVALID_ARGUMENT")).toBe(false);
  });

  it("friendlyError never blames the file for a 429", () => {
    const msg = friendlyError("gemini 429: RESOURCE_EXHAUSTED quota");
    expect(msg).not.toMatch(/malformed|unsupported/);
    expect(msg).toMatch(/rate-limited/);
  });
});
