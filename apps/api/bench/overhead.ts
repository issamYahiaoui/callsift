// Benchmark: processing time per call through the real AnalysisService, with
// every engine replaced by its fake at a KNOWN fixed delay. The provider's share
// of the wall time is then known exactly (audio || ASR, then the text vote), so
// what is left is Callsift's own overhead: container sniffing, Opus inspection,
// fusion, validation and accounting. Warm-up first, monotonic clock, raw samples
// written beside the summary.
//
//   pnpm exec tsx apps/api/bench/overhead.ts [out.json]
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import type { UsageRepository } from "@callsift/core";
import { FakeAcousticEngine, FakeAudioEngine, FakeTextEngine } from "../src/adapters/fake";
import { AnalysisService } from "../src/services/analysis.service";

const DELAY_MS = 50;
const WARMUP = 10;
const RUNS = 50;
/** Critical path of the fakes: audio and ASR in parallel, then the text vote. */
const PROVIDER_MS = DELAY_MS * 2;

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const clip = new Uint8Array(readFileSync(join(root, "eval/fixtures/spoken_injection.ogg")));
const usage: UsageRepository = {
  check: async () => ({ allowed: true }),
  record: async () => {},
  today: async () => ({ audioMin: 0, costUsd: 0, dailyCapMin: 0 }),
};
const service = new AnalysisService(
  new FakeAudioEngine(DELAY_MS),
  new FakeAcousticEngine(DELAY_MS),
  new FakeTextEngine(DELAY_MS),
  new FakeAudioEngine(DELAY_MS),
  usage,
);

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const round = (x: number) => Math.round(x * 100) / 100;

async function main() {
  for (let i = 0; i < WARMUP; i += 1) await service.analyze(clip, "clip.ogg");
  const totals: number[] = [];
  for (let i = 0; i < RUNS; i += 1) {
    const t0 = performance.now();
    const out = await service.analyze(clip, "clip.ogg");
    totals.push(performance.now() - t0);
    if (!out.ok) throw new Error(`analysis failed: ${out.error}`);
  }
  const overhead = totals.map((t) => t - PROVIDER_MS);
  const commit = execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim();
  const result = {
    benchmark: "processing time per call, fake engines at a fixed delay",
    clip: "eval/fixtures/spoken_injection.ogg (35 s Ogg Opus, 104 kB)",
    fakeDelayMs: DELAY_MS,
    providerCriticalPathMs: PROVIDER_MS,
    warmup: WARMUP,
    runs: RUNS,
    clock: "performance.now() (monotonic)",
    machine: `${os.cpus()[0]?.model ?? "unknown"} x${os.cpus().length}, ${os.platform()} ${os.arch()}, Node ${process.version}`,
    commit,
    date: new Date().toISOString().slice(0, 10),
    totalMs: { p50: round(pct(totals, 50)), p95: round(pct(totals, 95)) },
    overheadMs: { p50: round(pct(overhead, 50)), p95: round(pct(overhead, 95)) },
    samplesMs: totals.map(round),
  };
  const out = process.argv[2] ?? join(root, "bench/results.json");
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `total p50 ${result.totalMs.p50} ms, p95 ${result.totalMs.p95} ms; ` +
      `overhead p50 ${result.overheadMs.p50} ms, p95 ${result.overheadMs.p95} ms -> ${out}`,
  );
}

await main();
