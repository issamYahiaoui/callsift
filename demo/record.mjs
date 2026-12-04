// Drives the real dashboard with Playwright and records two videos: a short demo
// (under 30 s, becomes assets/demo.gif) and a captioned walkthrough (1-3 min,
// becomes docs/walkthrough.mp4). Captions are drawn into the page, so they are
// part of the recording. Called by demo/run.sh.
//
//   node demo/record.mjs <base-url> <calls.zip> <out-dir>
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const [base, zip, out] = process.argv.slice(2);
if (!base || !zip || !out) throw new Error("usage: node demo/record.mjs <base-url> <zip> <out>");

const SIZE = { width: 1280, height: 800 };

async function caption(page, text) {
  await page.evaluate((t) => {
    let el = document.getElementById("demo-caption");
    if (!el) {
      el = document.createElement("div");
      el.id = "demo-caption";
      Object.assign(el.style, {
        position: "fixed",
        left: "50%",
        bottom: "28px",
        transform: "translateX(-50%)",
        maxWidth: "80%",
        padding: "12px 20px",
        borderRadius: "10px",
        background: "rgba(10,10,10,0.92)",
        border: "1px solid #757575",
        color: "#fff",
        font: '500 20px/1.35 "DM Sans", system-ui, sans-serif',
        textAlign: "center",
        zIndex: "99999",
        pointerEvents: "none",
      });
      document.body.appendChild(el);
    }
    el.textContent = t;
    el.style.display = t ? "block" : "none";
  }, text);
}

/** Login, upload a ZIP with a manifest, start, and wait for every row to finish. */
async function run(page, { pace, captions }) {
  const say = async (text, ms = pace) => {
    if (captions) await caption(page, text);
    await page.waitForTimeout(ms);
  };
  await page.goto(base);
  await page.getByLabel("Username").waitFor();
  await say("Callsift classifies call recordings into a strict 9-field QA schema.", pace * 2);
  await page.getByLabel("Username").pressSequentially("demo", { delay: 40 });
  await page.getByLabel("Password").pressSequentially("demo-password", { delay: 25 });
  await say("Sign in to the dashboard.", pace / 2);
  await page.getByRole("button", { name: /sign in/i }).click();

  await page
    .getByRole("link", { name: /new batch|upload your first batch/i })
    .first()
    .click();
  await say("A batch is a ZIP or folder of audio plus a labels.csv manifest (name, result_json).");
  await page.locator('input[type="file"][accept=".zip"]').setInputFiles(zip);
  await page.getByText("Validation report").waitFor();
  await say(
    "Everything is validated in the browser first: nothing uploads or spends yet.",
    pace * 2,
  );

  await page.getByRole("button", { name: /^upload/i }).click();
  await page.getByText("All files uploaded.").waitFor({ timeout: 60_000 });
  await say("Files go to R2; then one durable Workflow processes the batch.");
  await page.getByRole("button", { name: /start processing/i }).click();

  await page.waitForURL(/#\/b\//);
  await say(
    "Each clip runs through an audio LLM, ASR and a transcript vote, fused by rules.",
    pace * 2,
  );
  await page.waitForFunction(
    () => !/processing|pending|uploaded/i.test(document.querySelector("tbody")?.innerText ?? "x"),
    undefined,
    { timeout: 120_000, polling: 500 },
  );
  await say("Every row ends with a schema-valid result, its cost and its time.", pace * 2);
}

async function record(name, opts) {
  // DEMO_CHROMIUM points at an already installed Chromium when Playwright's own build is absent.
  const executablePath = process.env.DEMO_CHROMIUM || undefined;
  const browser = await chromium.launch({ executablePath });
  const context = await browser.newContext({
    viewport: SIZE,
    recordVideo: { dir: join(out, name), size: SIZE },
    colorScheme: "light",
  });
  const page = await context.newPage();
  await run(page, opts);
  if (opts.extra) await opts.extra(page);
  if (opts.still) await page.screenshot({ path: opts.still });
  await context.close();
  await browser.close();
}

await record("short", { pace: 900, captions: true, still: "assets/demo.png" });

await record("walkthrough", {
  pace: 3200,
  captions: true,
  async extra(page) {
    const say = async (t, ms = 4500) => {
      await caption(page, t);
      await page.waitForTimeout(ms);
    };
    await say("Labelled rows are scored field by field against the manifest.");
    await page.locator("tbody tr").first().click();
    await say("Open a row to see each engine's raw verdict, the fusion notes and timings.", 7000);
    await page.mouse.wheel(0, 500);
    await say(
      "Fusion is deterministic: the text vote can only move a label it has evidence for.",
      7000,
    );
    await page.mouse.wheel(0, -500);
    await say("Download results as CSV or JSON, or a diagnostics CSV with per-stage cost.", 6000);
    await say("This run used the deterministic fake engines: no API keys, no spend.", 5000);
    await say("Set ENGINE_MODE=live with a Gemini key to classify real calls.", 5000);
    await caption(page, "");
  },
});
