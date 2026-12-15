// The sidecar calibration's numbers, replayed through the real fusion rules.
//
// eval/calibrate_sidecar.py fits the sidecar thresholds on the probe set and
// reports accuracy with the sidecar on. It computes "on" with a Python copy of
// the rules; this test runs every probe clip's stored answer and measured signals
// through `applySidecar` itself and requires the same fields, so the report can
// never describe rules that fusion does not run.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import calibration from "../src/calibration.json" with { type: "json" };
import { applySidecar, type AcousticFields } from "../src/fusion";
import type { SidecarSignals } from "../src/index";

const evalDir = fileURLToPath(new URL("../../../eval/", import.meta.url));

type Measured = {
  name: string;
  dnsmos: { sig: number; bak: number; ovrl: number; bakMin: number; ovrlMin: number } | null;
  overlap: { fraction: number; seconds: number; speechFraction: number } | null;
  yamnetQuiet: { label: string; score: number }[] | null;
};
type Replay = {
  calibration: Record<string, number>;
  clips: { name: string; off: AcousticFields; on: AcousticFields }[];
};

const measured = new Map(
  readFileSync(`${evalDir}probe/sidecar_signals.jsonl`, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Measured)
    .map((m) => [m.name, m]),
);
const replay = JSON.parse(readFileSync(`${evalDir}probe/sidecar_replay.json`, "utf8")) as Replay;

/** The committed measurements in the wire shape; fusion reads only these fields. */
function signals(m: Measured): SidecarSignals {
  return {
    schema: 1,
    decode: {
      durationSec: 30,
      sampleRate: 16000,
      samples: 480000,
      sourceSampleRate: 48000,
      sourceChannels: 1,
      sourceCodec: "opus",
      sourceFormat: "ogg",
    },
    truncated: false,
    dnsmos: m.dnsmos && { ...m.dnsmos, windowsScored: 1, windowsAvailable: 1, windows: [] },
    yamnet: m.yamnetQuiet && { frames: 1, quietFrames: 1, top: [], quiet: m.yamnetQuiet },
    overlap: m.overlap && { ...m.overlap, frames: 1, frameSec: 0.017, chunks: 1 },
    ser: null,
    cpuMs: 0,
    wallMs: 0,
  };
}

/** Key order does not matter, values do. */
const canonical = (fields: AcousticFields) =>
  JSON.stringify(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));

describe("sidecar calibration replay", () => {
  it("was written for the thresholds fusion ships with", () => {
    const shipped = calibration.sidecar as Record<string, unknown>;
    for (const [key, value] of Object.entries(replay.calibration)) {
      expect(shipped[key], key).toBe(value);
    }
  });

  it("covers every measured probe clip", () => {
    expect(replay.clips.map((c) => c.name).sort()).toEqual([...measured.keys()].sort());
  });

  it("every clip comes out of applySidecar as the report says", () => {
    const mismatched = replay.clips.filter((clip) => {
      const m = measured.get(clip.name);
      if (!m) throw new Error(`no measurement for ${clip.name}`);
      const sidecar = { ok: true as const, ms: 0, costUsd: 0, data: signals(m) };
      const on = applySidecar(clip.off, sidecar, null, []);
      return canonical(on) !== canonical(clip.on);
    });
    expect(mismatched.map((c) => c.name)).toEqual([]);
  });
});
