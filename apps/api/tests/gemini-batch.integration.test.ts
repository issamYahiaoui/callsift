// GeminiBatchJobs against a local stand-in for the Gemini endpoints it calls
// (Files API upload, batchGenerateContent, operation polling, cancel). The base
// URL is configuration, so the adapter runs unchanged; no key, no network.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GeminiBatchJobs } from "../src/adapters/gemini-batch";

const verdict = {
  background_sounds_heard: "none",
  customer_evidence: "thanks a lot",
  emotional_tone: "satisfied",
  emotional_intensity: "medium",
  background_noise_present: false,
  background_noise_type: "",
  background_noise_severity: "none",
  audio_quality: "clear",
  speaker_overlap_present: false,
  long_silence_present: false,
  confidence: 0.8,
  secondary_tone: "neutral",
  language: "english",
};
const usage = {
  promptTokenCount: 1500,
  candidatesTokenCount: 100,
  promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1000 }],
};

type Seen = { method: string; path: string; body: string; key: string | undefined };
let server: Server;
let baseUrl: string;
const seen: Seen[] = [];
let polls = 0;
let submitted: { request: { contents: unknown[] }; metadata: { key: string } }[] = [];

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await read(req);
    const path = req.url ?? "";
    seen.push({
      method: req.method ?? "",
      path,
      body,
      key: req.headers["x-goog-api-key"] as string,
    });
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    if (path === "/upload/v1beta/files") {
      return json(200, {}, { "X-Goog-Upload-URL": `${baseUrl}/upload-session/${seen.length}` });
    }
    if (path.startsWith("/upload-session/")) {
      const id = path.split("/").pop();
      return json(200, {
        file: { name: `files/${id}`, uri: `${baseUrl}/files/${id}`, state: "ACTIVE" },
      });
    }
    if (path === "/v1beta/models/gemini-3.1-flash-lite:batchGenerateContent") {
      submitted = JSON.parse(body).batch.input_config.requests.requests;
      return json(200, { name: "batches/job1", metadata: { state: "BATCH_STATE_PENDING" } });
    }
    if (path === "/v1beta/batches/job1" && req.method === "GET") {
      polls++;
      if (polls < 2)
        return json(200, { name: "batches/job1", metadata: { state: "BATCH_STATE_RUNNING" } });
      // Responses come back in a different order: matching must use the key.
      const inlined = [...submitted].reverse().map((r) =>
        r.metadata.key === "bad"
          ? { metadata: r.metadata, error: { message: "audio could not be decoded" } }
          : {
              metadata: r.metadata,
              response: {
                candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] } }],
                usageMetadata: usage,
              },
            },
      );
      return json(200, {
        name: "batches/job1",
        done: true,
        metadata: { state: "BATCH_STATE_SUCCEEDED" },
        response: { inlinedResponses: { inlinedResponses: inlined } },
      });
    }
    if (path === "/v1beta/batches/job1:cancel") return json(200, {});
    if (path === "/v1beta/batches/failed") {
      return json(200, {
        name: "batches/failed",
        done: true,
        metadata: { state: "BATCH_STATE_FAILED" },
      });
    }
    json(404, { error: { message: `no route ${path}` } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("GeminiBatchJobs (local stand-in for the Gemini API)", () => {
  it("stages clips, submits one job, polls it and matches verdicts by key", async () => {
    const jobs = new GeminiBatchJobs({ apiKey: "test-key", baseUrl });
    const bytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);

    const refs = await Promise.all(
      ["a", "b", "bad"].map(() => jobs.stage({ bytes, mimeType: "audio/ogg" })),
    );
    expect(refs.every((r) => r.ok)).toBe(true);
    const clips = ["a", "b", "bad"].map((key, i) => ({
      key,
      ref: (refs[i] as { value: string }).value,
      mimeType: "audio/ogg",
    }));

    const job = await jobs.submit(clips);
    expect(job).toEqual({ ok: true, value: "batches/job1" });
    expect(submitted).toHaveLength(3);
    // File references, not base64 audio: the job body stays small at any batch size.
    expect(JSON.stringify(submitted[0]!.request.contents)).toContain(clips[0]!.ref);
    expect(JSON.stringify(submitted)).not.toContain("inlineData");

    expect(await jobs.status("batches/job1")).toEqual({ state: "running" });
    expect(await jobs.status("batches/job1")).toEqual({ state: "succeeded" });

    const out = await jobs.results("batches/job1", ["a", "b", "bad", "missing"]);
    expect(out.a).toMatchObject({ ok: true, data: { emotional_tone: "satisfied" } });
    expect(out.b?.ok).toBe(true);
    // Batch rate: half of (1000 audio * 0.5 + 500 text * 0.25 + 100 out * 1.5) / 1e6.
    expect(out.a?.costUsd).toBeCloseTo((0.5 * (500 + 125 + 150)) / 1e6, 12);
    expect(out.a && out.a.ok && out.a.meta?.via).toBe("batch");
    expect(out.bad).toMatchObject({ ok: false });
    expect(out.bad && !out.bad.ok && out.bad.error).toMatch(/could not be decoded/);
    expect(out.missing?.ok).toBe(false);

    await jobs.cancel("batches/job1");
    expect(seen.some((s) => s.path === "/v1beta/batches/job1:cancel")).toBe(true);
    expect(
      seen.filter((s) => !s.path.startsWith("/upload-session")).every((s) => s.key === "test-key"),
    ).toBe(true);
  });

  it("reports a failed job state and a refused submission as values, never throws", async () => {
    const jobs = new GeminiBatchJobs({ apiKey: "k", baseUrl: `${baseUrl}/nowhere` });
    const job = await jobs.submit([{ key: "a", ref: "x", mimeType: "audio/ogg" }]);
    expect(job.ok).toBe(false);
    expect(await jobs.submit([])).toMatchObject({ ok: false });
    // A poll that fails is a blip, not a verdict on the job.
    expect(await jobs.status("batches/unknown")).toEqual({ state: "running" });
    const live = new GeminiBatchJobs({ apiKey: "k", baseUrl });
    expect(await live.status("batches/failed")).toEqual({
      state: "failed",
      error: "gemini batch BATCH_STATE_FAILED",
    });
  });
});
