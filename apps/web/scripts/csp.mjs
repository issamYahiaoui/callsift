// Next.js inlines its bootstrap/RSC-payload scripts into the exported HTML, which a
// strict `script-src 'self'` blocks. A static export cannot use per-request nonces,
// so we hash every inline script at build time and pin those hashes in _headers.
// Weakening the policy with 'unsafe-inline' would defeat the point of having one.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = "out";
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;

const htmlFiles = readdirSync(OUT, { recursive: true }).filter(
  (f) => typeof f === "string" && f.endsWith(".html"),
);

const hashes = new Set();
for (const file of htmlFiles) {
  const html = readFileSync(join(OUT, file), "utf8");
  for (const [, body] of html.matchAll(INLINE_SCRIPT)) {
    if (!body) continue;
    hashes.add(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
}

const scriptSrc = ["'self'", ...hashes].join(" ");
const csp = [
  "default-src 'self'",
  `script-src ${scriptSrc}`,
  "style-src 'self' 'unsafe-inline'", // Next emits inline <style> for critical CSS
  "connect-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

writeFileSync(
  join(OUT, "_headers"),
  `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000; includeSubDomains

/
  Cache-Control: no-cache
/index.html
  Cache-Control: no-cache

# Next emits content-hashed filenames under /_next/static, so these are immutable.
/_next/static/*
  Cache-Control: public, max-age=31536000, immutable
`,
);

console.log(`csp: pinned ${hashes.size} inline-script hash(es) across ${htmlFiles.length} page(s)`);
