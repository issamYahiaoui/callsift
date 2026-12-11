// Drives the built playground (apps/web/out) in Chromium: the default preset renders
// a result that matches the recording, an edit changes it, and a bad edit explains
// itself. Run `pnpm build` first, then `pnpm e2e`.
// PLAYWRIGHT_CHROMIUM=/path/to/chrome uses an existing browser instead of Playwright's.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const OUT = join(import.meta.dirname, "..", "out");
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".txt": "text/plain",
  ".woff2": "font/woff2",
};

/** Resolves a path the way Workers static assets do: exact file, then `.html`, then `/index.html`. */
function resolve(urlPath) {
  const clean = normalize(decodeURIComponent(urlPath.split("?")[0])).replace(/^(\.\.[/\\])+/, "");
  for (const candidate of [clean, `${clean}.html`, join(clean, "index.html")]) {
    const file = join(OUT, candidate);
    if (file.startsWith(OUT) && existsSync(file) && statSync(file).isFile()) return file;
  }
  return null;
}

let server, browser, base;

before(async () => {
  assert.ok(existsSync(join(OUT, "playground.html")), "run `pnpm build` first");
  server = createServer((req, res) => {
    // Signed out: the dashboard asks for its session and gets the Worker's 401.
    if (req.url?.startsWith("/api/me")) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ success: false, error: { message: "Sign in first" } }));
    }
    const file = resolve(req.url ?? "/");
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM || undefined;
  browser = await chromium.launch({ executablePath });
});

after(async () => {
  await browser?.close();
  server?.close();
});

async function open(options = {}) {
  const page = await browser.newPage(options);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/playground`);
  await page.getByTestId("result").waitFor();
  return { page, errors };
}

const cell = (page, field) => page.locator(`[data-field="${field}"] td`).first();

test("the default preset shows the fused result, matching the recording", async () => {
  const { page, errors } = await open();
  assert.match(await page.getByTestId("match").innerText(), /Same as the recorded result/);
  assert.equal(await cell(page, "emotional_tone").innerText(), "upset");
  assert.equal(await cell(page, "confidence").innerText(), "0.86");
  assert.deepEqual(errors, []);
  await page.close();
});

test("an edited input changes the result and names the rule", async () => {
  const { page } = await open();
  const editor = page.getByLabel("Engine outputs (JSON, editable)");
  const json = JSON.parse(await editor.inputValue());
  json.asr.longestGapSec = 14;
  await editor.fill(JSON.stringify(json, null, 2));
  assert.equal(await cell(page, "long_silence_present").innerText(), "true");
  assert.match(await page.getByTestId("match").innerText(), /1 field differ/);
  assert.match(await page.getByTestId("notes").innerText(), /silence override/);

  await editor.fill("{ not json");
  assert.match(await page.getByRole("alert").first().innerText(), /Not valid JSON/);
  await page.getByRole("button", { name: "Reset" }).click();
  assert.match(await page.getByTestId("match").innerText(), /Same as the recorded result/);
  await page.close();
});

test("presets and the 6 kbps clip work from the keyboard on a phone-sized screen", async () => {
  const { page } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await page.getByRole("button", { name: "Outcome boundary" }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await cell(page, "emotional_tone").innerText(), "satisfied");

  await page.getByLabel("Same call, 6 kbps").check();
  await page.getByText("median packet ·").waitFor();
  assert.equal(await cell(page, "audio_quality").innerText(), "severely_impaired");
  assert.match(await page.getByTestId("notes").innerText(), /codec floor/);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, "no horizontal scroll at phone width");
  await page.close();
});

test("dark by default whatever the system says; the icon button switches and remembers", async () => {
  const { page } = await open({ colorScheme: "light" });
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme ?? "dark");
  assert.equal(await theme(), "dark");
  const button = page.getByRole("button", { name: "Light theme" });
  assert.equal((await button.innerText()).trim(), "", "the theme switch is an icon, not a word");
  await button.click();
  assert.equal(await theme(), "light");
  await page.reload();
  await page.getByTestId("result").waitFor();
  assert.equal(await theme(), "light");
  await page.close();
});

test("the header links all projects; the result is a shared block with Copy and sorting", async () => {
  const { page, errors } = await open();
  const all = page.getByRole("link", { name: "All projects" });
  assert.equal(await all.getAttribute("href"), "https://agent-stack.mr-issam-yahiaoui.workers.dev");
  const block = page.locator("figure.block").filter({ has: page.getByTestId("result") });
  assert.equal(await block.getByRole("button", { name: "Copy" }).count(), 1);
  const fields = () => page.locator("[data-field] th").allInnerTexts();
  assert.equal((await fields())[0], "emotional_tone");
  await page.getByRole("button", { name: "Field" }).click();
  assert.equal((await fields())[0], "audio_quality");
  await page.getByRole("button", { name: "Field" }).click();
  assert.equal((await fields())[0], "speaker_overlap_present");
  assert.deepEqual(errors, []);
  await page.close();
});

test("the sign-in page links the walkthrough video, which ships with the site", async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/`);
  const link = page.getByRole("link", { name: "watch the captioned walkthrough video" });
  assert.equal(await link.getAttribute("href"), "/walkthrough.mp4");
  const video = await page.request.get(`${base}/walkthrough.mp4`);
  assert.equal(video.status(), 200);
  assert.equal(video.headers()["content-type"], "video/mp4");
  assert.ok((await video.body()).length > 100_000, "the walkthrough is a real video, not a stub");
  await page.close();
});
