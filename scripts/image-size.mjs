// Measures the acoustic sidecar image for the README's numbers table.
//
//   node scripts/image-size.mjs [image]          write stats/sidecar-image.json
//   node scripts/image-size.mjs [image] --check  fail if the committed size is stale
//       [--out=<file>]                           with --check: also write the fresh numbers
//
// The image (default `callsift-sidecar`, the default build target) must already be
// built. Two sizes are recorded: the files on the image's filesystem (`du` inside it),
// and the gzip size of `docker save`, which is close to what a registry transfers on a
// cold pull whether the local store keeps layers compressed or not.
//
// The base image and Debian's ffmpeg are not pinned to a digest, so a rebuild can
// move by a few percent with no change in this repo. --check therefore allows
// TOLERANCE either way and prints the fresh measurement when it fails.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGzip } from "node:zlib";

const ROOT = new URL("..", import.meta.url).pathname;
const OUT = join(ROOT, "stats/sidecar-image.json");
const TOLERANCE = 0.05;

const args = process.argv.slice(2);
const check = args.includes("--check");
const image = args.find((a) => !a.startsWith("--")) ?? "callsift-sidecar";
const out = args.find((a) => a.startsWith("--out="))?.slice("--out=".length);

// `docker image inspect`'s Size means different things under the classic and the
// containerd image store, so the unpacked size is counted inside the image instead:
// every file on its root filesystem, without the mounts a container adds.
function unpackedBytes(ref) {
  const raw = execFileSync(
    "docker",
    ["run", "--rm", "--network", "none", "--entrypoint", "du", ref, "-sxb", "/"],
    { encoding: "utf8" },
  );
  const bytes = Number(raw.trim().split(/\s+/)[0]);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`unexpected du output: ${raw}`);
  return bytes;
}

function savedGzipBytes(ref) {
  return new Promise((resolve, reject) => {
    const save = spawn("docker", ["image", "save", ref], { stdio: ["ignore", "pipe", "inherit"] });
    const gzip = createGzip({ level: 6 });
    let bytes = 0;
    gzip.on("data", (chunk) => (bytes += chunk.length));
    gzip.on("end", () => resolve(bytes));
    gzip.on("error", reject);
    save.on("error", reject);
    save.on("close", (code) => code !== 0 && reject(new Error(`docker save exited ${code}`)));
    save.stdout.pipe(gzip);
  });
}

const fresh = {
  image,
  target: "runtime",
  bytes: unpackedBytes(image),
  gzipBytes: await savedGzipBytes(image),
};

const mb = (b) => `${Math.round(b / 1e6)} MB`;
const json = `${JSON.stringify(fresh, null, 2)}\n`;

if (check) {
  if (out) writeFileSync(out, json);
  console.log(`measured: ${JSON.stringify(fresh)}`);
  if (!existsSync(OUT)) {
    console.error("image-size: stats/sidecar-image.json is missing: run `make image-size`");
    process.exit(1);
  }
  const committed = JSON.parse(readFileSync(OUT, "utf8"));
  const drift = Object.fromEntries(
    ["bytes", "gzipBytes"].map((k) => [k, fresh[k] / committed[k] - 1]),
  );
  const stale = Object.entries(drift).filter(([, d]) => Math.abs(d) > TOLERANCE);
  if (stale.length) {
    for (const [k, d] of stale) {
      console.error(
        `image-size: ${k} ${mb(fresh[k])} is ${(d * 100).toFixed(1)}% off the committed ${mb(committed[k])}`,
      );
    }
    console.error("image-size: rebuild the image, run `make image-size`, then `make stats`");
    process.exit(1);
  }
  console.log(`image-size: committed sizes are within ${TOLERANCE * 100}% of the build`);
} else {
  writeFileSync(OUT, json);
  console.log(`${image}: ${mb(fresh.bytes)} unpacked, ${mb(fresh.gzipBytes)} gzip`);
}
