// Builds the playground presets from the committed probe run (eval/results-probe.jsonl).
//
// Every engine output and every recorded result below is copied from that file,
// never typed by hand. The one thing the probe rows do not store is the ASR
// measurements (word count, longest gap, ...), so each preset states the values it
// uses and why they are consistent with the recorded notes; the web tests check that
// fusing each preset reproduces the recorded result and notes exactly.
//
//   node scripts/playground-presets.mjs          # rewrite apps/web/lib/playground-presets.json
//   node scripts/playground-presets.mjs --check  # fail when the committed file is stale
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS = join(ROOT, "eval/results-probe.jsonl");
const OUT = join(ROOT, "apps/web/lib/playground-presets.json");

const DATASETS = {
  "CREMA-D": "https://github.com/CheyneyComputerScience/CREMA-D",
  VoxConverse: "https://github.com/joonson/voxconverse",
};

/**
 * ASR values the probe rows do not store. A text vote was cast on every preset, so
 * the transcript had at least five words in a confident language; no silence note
 * was recorded, so the longest gap was under the 10 s threshold.
 */
const ASR = { wordCount: 24, languageProb: 0.97, longestGapSec: 1.2, meanLogprob: -0.31 };

const PICKS = [
  {
    id: "agree",
    clip: "crema_int_ANG_HI_1.ogg",
    title: "Engines agree",
    rule: "The audio engine and the text vote both say upset, so fusion keeps it with full agreement.",
  },
  {
    id: "rare-class",
    clip: "crema_int_ANG_HI_2.ogg",
    title: "Rare-class protection",
    rule: "A confident audio upset is kept over a lukewarm neutral text vote: anger in the voice needs no angry words.",
  },
  {
    id: "outcome",
    clip: "overlap_false_oenox.ogg",
    title: "Outcome boundary",
    rule: "A confident satisfied text vote lifts an audio neutral: words can prove a positive close.",
  },
  {
    id: "secondary-flip",
    clip: "overlap_true_mevkw.ogg",
    title: "Secondary flip",
    rule: "The text vote matches the audio engine's own second choice, and two signals outvote one.",
  },
];

const rows = new Map(
  readFileSync(RESULTS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((r) => [r.name, r]),
);

const presets = PICKS.map(({ id, clip, title, rule }) => {
  const r = rows.get(clip);
  if (!r) throw new Error(`${clip} is not in ${RESULTS}`);
  const audio = r.engines.audio_only;
  const vote = r.engines.text_vote;
  const dataset = Object.keys(DATASETS).find((d) => r.source.startsWith(d));
  if (!dataset) throw new Error(`unknown dataset for ${clip}: ${r.source}`);
  return {
    id,
    title,
    rule,
    source: {
      clip,
      description: r.source,
      dataset,
      datasetUrl: DATASETS[dataset],
      license: r.license,
      label: r.want,
    },
    input: {
      audio,
      text: {
        tone: vote.emotional_tone,
        intensity: vote.emotional_intensity,
        confidence: vote.confidence,
      },
      asr: { durationSec: r.durationSec, ...ASR },
    },
    recorded: { result: r.result, notes: r.notes },
  };
});

// Formatted the way `pnpm lint` checks it, so a regenerated file is a clean diff.
const json = await format(JSON.stringify(presets), {
  ...(await resolveConfig(OUT)),
  filepath: OUT,
});
if (process.argv.includes("--check")) {
  if (readFileSync(OUT, "utf8") !== json) {
    console.error(`${OUT} is stale: run node scripts/playground-presets.mjs`);
    process.exit(1);
  }
  console.log("playground presets: up to date");
} else {
  writeFileSync(OUT, json);
  console.log(`wrote ${presets.length} presets to ${OUT}`);
}
