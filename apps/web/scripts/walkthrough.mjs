// Ships the captioned walkthrough with the site, so the deployed dashboard can play it
// without a sign-in. The video lives once in docs/ (demo/run.sh regenerates it on each
// release); the build copies it into the static export instead of keeping a second copy.
import { copyFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const SOURCE = join(import.meta.dirname, "..", "..", "..", "docs", "walkthrough.mp4");
const TARGET = join("out", "walkthrough.mp4");

if (!existsSync(SOURCE) || statSync(SOURCE).size === 0) {
  console.error(`walkthrough: ${SOURCE} is missing or empty; run \`pnpm demo\` to generate it`);
  process.exit(1);
}
copyFileSync(SOURCE, TARGET);
console.log(`walkthrough: copied ${statSync(TARGET).size} bytes to ${TARGET}`);
