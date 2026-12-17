// Integration test for the D1 adapter: the Drizzle repositories run against a real
// local D1 (Miniflare's workerd-backed SQLite) with the committed migrations applied.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AnalysisResult } from "@callsift/core";
import { D1BatchRepository, D1FileRepository, D1UsageRepository } from "../src/adapters/d1";

const MIGRATIONS = join(__dirname, "..", "drizzle");

const RESULT: AnalysisResult = {
  emotional_tone: "neutral",
  emotional_intensity: "low",
  background_noise_present: false,
  background_noise_type: "",
  background_noise_severity: "none",
  audio_quality: "clear",
  speaker_overlap_present: false,
  long_silence_present: false,
  confidence: 0.9,
} as AnalysisResult;

let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: "export default {}", d1Databases: ["DB"] });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const statements = readFileSync(join(MIGRATIONS, file), "utf8").split(
      "--> statement-breakpoint",
    );
    for (const s of statements) if (s.trim()) await db.prepare(s).run();
  }
}, 30_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("D1 repositories (Drizzle)", () => {
  it("creates a batch, tracks files through their lifecycle and finalizes", async () => {
    const batches = new D1BatchRepository(db);
    const files = new D1FileRepository(db);
    const id = await batches.create({
      manifestName: "labels.csv",
      files: [
        { name: "a.ogg", sizeBytes: 10, expectedJson: null },
        { name: "b.ogg", sizeBytes: 20, expectedJson: '{"emotional_tone":"neutral"}' },
      ],
    });

    expect(await batches.claimForProcessing(id)).toBe(true);
    expect(await batches.claimForProcessing(id)).toBe(false);
    expect(await batches.countRunning()).toBe(1);

    const a = await files.findPlanned(id, "a.ogg");
    const b = await files.findPlanned(id, "b.ogg");
    expect(a?.storageKey).toBe(`batches/${id}/a.ogg`);
    await files.markUploaded(a!.id, 10);
    await files.markUploaded(b!.id, 20);
    expect((await files.listUploaded(id)).map((f) => f.name)).toEqual(["a.ogg", "b.ogg"]);

    expect(await files.markProcessing(a!.id)).toBe(1);
    expect(await files.markProcessing(a!.id)).toBe(2);
    const save = {
      fileId: a!.id,
      batchId: id,
      result: RESULT,
      resultJson: JSON.stringify(RESULT),
      engines: { audio: { tone: "neutral" } },
      agreement: 1,
      tiebreakUsed: true,
      language: "en",
      timings: { whisperMs: 1, geminiAudioMs: 2, textVoteMs: 3, tiebreakMs: 4, totalMs: 10 },
      costUsd: 0.001,
      notes: ["n1"],
    };
    await files.saveResult(save);
    await files.saveResult({ ...save, costUsd: 0.002 }); // retry is an upsert
    await files.markDone(a!.id, 30);
    await files.markError(b!.id, "gemini", "boom");
    await files.markError(a!.id, "late", "must not demote a done file");

    expect(await batches.countTiebreaks(id)).toBe(1);
    const listed = await files.listWithResults(id);
    expect(listed.map((f) => f.status)).toEqual(["done", "error"]);
    expect(listed[0]?.result?.emotional_tone).toBe("neutral");
    expect(listed[0]?.costUsd).toBe(0.002);
    expect(listed[0]?.notes).toEqual(["n1"]);
    expect(listed[1]?.notes).toEqual([]);
    expect(listed[1]?.expected).toEqual({ emotional_tone: "neutral" });

    const diag = await files.findDiagnostics(id, "a.ogg");
    expect(diag?.notes).toEqual(["n1"]);
    expect(diag?.timings.totalMs).toBe(10);

    const found = await batches.find(id);
    expect(found).toMatchObject({ doneFiles: 1, errorFiles: 1, totalFiles: 2 });
    expect(await batches.finalize(id)).toBe("done_with_errors");
    expect((await batches.find(id))?.totalCostUsd).toBe(0.002);
    expect((await batches.list()).map((x) => x.id)).toContain(id);

    expect((await batches.remove(id)).sort()).toEqual([
      `batches/${id}/a.ogg`,
      `batches/${id}/b.ogg`,
    ]);
    expect(await batches.find(id)).toBeNull();
  });

  it("enforces the daily and total audio budgets", async () => {
    const usage = new D1UsageRepository(db, { dailyMin: 2, totalMin: 3 });
    expect((await usage.check(60)).allowed).toBe(true);
    await usage.record(90, 0.01);
    await usage.record(10, 0.01);
    expect(await usage.today()).toMatchObject({ audioMin: 1.7, costUsd: 0.02, dailyCapMin: 2 });
    const verdict = await usage.check(60);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/daily/);
  });
});
