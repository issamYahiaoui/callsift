// Generates the README's "By the numbers" table. Every value is
// measured here or read from a committed results file; nothing is typed by hand.
//
//   node scripts/stats.mjs          measure, write stats/numbers.json, update README
//   node scripts/stats.mjs --check  fail if numbers.json or the README table is stale
//
// Needs scc (https://github.com/boyter/scc) on PATH, and uv for the sidecar count.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const ROOT = new URL("..", import.meta.url).pathname;
const NUMBERS = join(ROOT, "stats/numbers.json");
const README = join(ROOT, "README.md");
const START = "<!-- NUMBERS:START -->";
const END = "<!-- NUMBERS:END -->";
/** Timing values change run to run; --check compares everything else exactly. */
const VOLATILE = new Set(["testWallSec"]);

process.env.WRANGLER_SEND_METRICS = "false";

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20, ...opts });

function linesOfCode() {
  const sets = {
    source: {
      dirs: ["packages/core/src", "apps/api/src", "apps/web", "apps/api/sidecar"],
      exclude: ["tests", "e2e", "out", ".next", "node_modules", ".venv", "public"],
    },
    tests: {
      dirs: [
        "packages/core/tests",
        "apps/api/tests",
        "apps/web/tests",
        "apps/web/e2e",
        "apps/api/sidecar/tests",
      ],
      exclude: [],
    },
    evals: { dirs: ["eval"], exclude: ["data", ".venv", "fixtures"] },
  };
  const out = {};
  for (const [name, { dirs, exclude }] of Object.entries(sets)) {
    const args = ["--format", "json", "--no-cocomo", "--exclude-ext", "json,md,txt,csv,lock"];
    if (exclude.length) args.push("--exclude-dir", exclude.join(","));
    const langs = JSON.parse(run("scc", [...args, ...dirs]));
    out[name] = Object.fromEntries(
      langs
        .filter((l) => l.Code > 0 && !["License", "Plain Text"].includes(l.Name))
        .sort((a, b) => b.Code - a.Code)
        .map((l) => [l.Name, l.Code]),
    );
  }
  return out;
}

function typescriptTests() {
  const dir = mkdtempSync(join(tmpdir(), "callsift-stats-"));
  let tests = 0;
  let covered = 0;
  let total = 0;
  const t0 = process.hrtime.bigint();
  try {
    for (const ws of ["packages/core", "apps/api", "apps/web"]) {
      const report = join(dir, `${ws.replace("/", "-")}.json`);
      const cov = join(dir, `${ws.replace("/", "-")}-cov`);
      run(
        "pnpm",
        [
          "exec",
          "vitest",
          "run",
          "--reporter=json",
          `--outputFile=${report}`,
          "--coverage.enabled",
          "--coverage.provider=v8",
          "--coverage.reporter=json-summary",
          "--coverage.include=src/**",
          `--coverage.reportsDirectory=${cov}`,
        ],
        { cwd: join(ROOT, ws) },
      );
      const r = JSON.parse(readFileSync(report, "utf8"));
      if (r.numFailedTests > 0) throw new Error(`${ws}: ${r.numFailedTests} failing tests`);
      tests += r.numPassedTests;
      const lines = JSON.parse(readFileSync(join(cov, "coverage-summary.json"), "utf8")).total
        .lines;
      covered += lines.covered;
      total += lines.total;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const wall = Number(process.hrtime.bigint() - t0) / 1e9;
  return {
    tsTests: tests,
    tsLineCoverage: Math.round((covered / total) * 1000) / 10,
    testWallSec: Math.round(wall * 10) / 10,
  };
}

function sidecarTests() {
  const out = run("uv", ["run", "--locked", "pytest", "--collect-only", "-q"], {
    cwd: join(ROOT, "apps/api/sidecar"),
  });
  const m = out.match(/(\d+) tests? collected/);
  return m ? Number(m[1]) : null;
}

function runtimeDependencies() {
  const pkgs = ["packages/core", "apps/api", "apps/web"];
  const npm = new Set();
  for (const p of pkgs) {
    const deps = JSON.parse(readFileSync(join(ROOT, p, "package.json"), "utf8")).dependencies ?? {};
    for (const d of Object.keys(deps)) if (!d.startsWith("@callsift/")) npm.add(d);
  }
  const py = readFileSync(join(ROOT, "apps/api/sidecar/pyproject.toml"), "utf8");
  const block = py.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
  const pyDeps = [...block.matchAll(/"([A-Za-z0-9_.-]+)/g)].map((m) => m[1]);
  return { npm: npm.size, python: pyDeps.length };
}

function workerBundle() {
  const dir = mkdtempSync(join(tmpdir(), "callsift-bundle-"));
  // wrangler refuses to run without the assets directory. The Worker bundle does not
  // depend on the dashboard build, so an empty stand-in is enough when it is absent.
  const assets = join(ROOT, "apps/web/out");
  const madeAssets = !existsSync(assets);
  if (madeAssets) mkdirSync(assets, { recursive: true });
  try {
    run(
      "pnpm",
      ["exec", "wrangler", "deploy", "--dry-run", "--containers-rollout=none", "--outdir", dir],
      {
        cwd: join(ROOT, "apps/api"),
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    const js = readFileSync(join(dir, "index.js"));
    return { bytes: js.length, gzipBytes: gzipSync(js, { level: 9 }).length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (madeAssets) rmSync(assets, { recursive: true, force: true });
  }
}

/** Written by scripts/image-size.mjs after a Docker build; CI checks it against its own build. */
function sidecarImage() {
  const { bytes, gzipBytes } = JSON.parse(
    readFileSync(join(ROOT, "stats/sidecar-image.json"), "utf8"),
  );
  return { bytes, gzipBytes };
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

/** Accuracy, cost and time per call from the committed public-data probe run. */
function probeRun() {
  const rows = readFileSync(join(ROOT, "eval/results-probe.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const fields = {};
  for (const r of rows) {
    for (const [field, ok] of Object.entries(r.score ?? {})) {
      fields[field] ??= { correct: 0, labelled: 0 };
      fields[field].labelled += 1;
      if (ok) fields[field].correct += 1;
    }
  }
  const okRows = rows.filter((r) => r.ok);
  const cost = okRows.map((r) => r.cost);
  const wall = okRows.map((r) => r.wall_ms);
  const commits = [...new Set(rows.map((r) => r.commit).filter(Boolean))];
  return {
    clips: rows.length,
    // Rows from eval/run_eval.py record the commit they ran at; older rows do not.
    commit: commits.length === 1 ? commits[0].slice(0, 12) : null,
    fields: Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))),
    costUsd: { p50: pct(cost, 50), p95: pct(cost, 95) },
    wallMs: { p50: pct(wall, 50), p95: pct(wall, 95) },
  };
}

function measure() {
  return {
    loc: linesOfCode(),
    ...typescriptTests(),
    sidecarTests: sidecarTests(),
    dependencies: runtimeDependencies(),
    workerBundle: workerBundle(),
    sidecarImage: sidecarImage(),
    probe: probeRun(),
  };
}

const kb = (b) => `${Math.round(b / 1024)} kB`;
const langs = (o) =>
  Object.entries(o)
    .map(([k, v]) => `${k} ${v.toLocaleString("en-US")}`)
    .join(", ");
const mb = (b) => `${Math.round(b / 1e6)} MB`;
const usd = (x) => `$${x.toFixed(4)}`;

function render(n, bench) {
  const f = n.probe.fields;
  const acc = Object.entries(f)
    .map(([k, v]) => `${k} ${v.correct}/${v.labelled}`)
    .join(", ");
  const rows = [
    ["Source lines", langs(n.loc.source), "`scc`, code lines only, tests and evals excluded"],
    ["Test lines", langs(n.loc.tests), "`scc` over the test folders, browser tests included"],
    ["Eval lines", langs(n.loc.evals), "`scc eval/`, data and fixtures excluded"],
    [
      "Tests",
      `${n.tsTests} TypeScript (${n.tsLineCoverage}% line coverage of \`src/\`, ${n.testWallSec} s) + ${n.sidecarTests ?? "?"} Python`,
      "Vitest for core, api and web (V8 line coverage of core and api `src/`); `pytest --collect-only` for the sidecar",
    ],
    [
      "Runtime dependencies",
      `${n.dependencies.npm} npm + ${n.dependencies.python} Python`,
      "direct `dependencies` of core, api, web and the sidecar's `pyproject.toml`",
    ],
    [
      "Worker bundle",
      `${kb(n.workerBundle.bytes)} (${kb(n.workerBundle.gzipBytes)} gzip)`,
      "`wrangler deploy --dry-run`; the dashboard is served as static assets beside it",
    ],
    [
      "Sidecar image",
      `${mb(n.sidecarImage.bytes)} (${mb(n.sidecarImage.gzipBytes)} gzip)`,
      "default target of `apps/api/sidecar/Dockerfile`: files on its filesystem (`du -sxb /` inside it), and `docker save` gzipped; written by `make image-size`, checked by the CI Docker job within 5%",
    ],
    [
      "Accuracy per field (public data)",
      acc,
      `committed probe run, ${n.probe.clips} clips from public corpora, ${n.probe.commit ? `run at commit \`${n.probe.commit}\`` : "prompt before generalisation"} ([report](eval/report-probe.md))`,
    ],
    [
      "Cost per call",
      `p50 ${usd(n.probe.costUsd.p50)}, p95 ${usd(n.probe.costUsd.p95)}`,
      "same probe run, real Gemini + Workers AI pricing",
    ],
    [
      "Processing time per call",
      `p50 ${(n.probe.wallMs.p50 / 1000).toFixed(1)} s, p95 ${(n.probe.wallMs.p95 / 1000).toFixed(1)} s`,
      "same probe run, wall time of `/api/analyze-one` including the providers",
    ],
  ];
  if (bench) {
    rows.push([
      "Callsift's own overhead per call",
      `p50 ${bench.overheadMs.p50} ms, p95 ${bench.overheadMs.p95} ms`,
      `\`make bench\`: ${bench.runs} runs after ${bench.warmup} warm-up, fakes at a fixed ${bench.fakeDelayMs} ms, ${bench.machine}, commit ${bench.commit}, ${bench.date} ([raw](bench/results.json))`,
    ]);
  }
  return [
    "| | Value | How it was measured |",
    "|---|---|---|",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

function readmeWith(table) {
  const readme = readFileSync(README, "utf8");
  const a = readme.indexOf(START);
  const b = readme.indexOf(END);
  if (a < 0 || b < a) throw new Error(`README.md needs ${START} and ${END} markers`);
  return `${readme.slice(0, a + START.length)}\n\n${table}\n\n${readme.slice(b)}`;
}

const stable = (n) => JSON.stringify(n, (k, v) => (VOLATILE.has(k) ? undefined : v), 2);
const bench = existsSync(join(ROOT, "bench/results.json"))
  ? JSON.parse(readFileSync(join(ROOT, "bench/results.json"), "utf8"))
  : null;

if (process.argv.includes("--check")) {
  const committed = JSON.parse(readFileSync(NUMBERS, "utf8"));
  const fresh = measure();
  const problems = [];
  if (stable(fresh) !== stable(committed)) {
    problems.push("stats/numbers.json is out of date: run `make stats` and commit the result");
    console.error(`committed: ${stable(committed)}\nmeasured: ${stable(fresh)}`);
  }
  if (readmeWith(render(committed, bench)) !== readFileSync(README, "utf8")) {
    problems.push("README.md's numbers table does not match stats/numbers.json: run `make stats`");
  }
  if (problems.length) {
    for (const p of problems) console.error(`stats: ${p}`);
    process.exit(1);
  }
  console.log("stats: README numbers are current");
} else {
  const n = measure();
  writeFileSync(NUMBERS, `${JSON.stringify(n, null, 2)}\n`);
  writeFileSync(README, readmeWith(render(n, bench)));
  console.log(render(n, bench));
}
