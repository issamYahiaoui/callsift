#!/usr/bin/env bash
# Regenerates the README demo (assets/demo.gif + assets/demo.png) and the
# walkthrough video (docs/walkthrough.mp4) from scratch: builds the dashboard,
# starts the Worker locally on the fake engines with an empty database, drives the
# real UI with Playwright (demo/record.mjs), and encodes the recordings with ffmpeg.
# Needs Node, ffmpeg and a Playwright Chromium (or DEMO_CHROMIUM=/path/to/chrome). No API keys, no network calls.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
PORT="${DEMO_PORT:-8799}"
trap 'kill "${WRANGLER_PID:-0}" 2>/dev/null || true; rm -rf "$WORK"' EXIT

"$ROOT/demo/make-clips.sh" "$WORK/in" >/dev/null
[[ -f "$ROOT/apps/web/out/index.html" && -z "${DEMO_REBUILD:-}" ]] || pnpm -C "$ROOT" build >/dev/null

cd "$ROOT/apps/api"
pnpm exec wrangler d1 migrations apply callsift-db --local --persist-to "$WORK/state" >/dev/null
pnpm exec wrangler dev --local --port "$PORT" --persist-to "$WORK/state" \
  --var ENGINE_MODE:fake --var AUTH_USERNAME:demo --var AUTH_PASSWORD:demo-password \
  --var SESSION_SECRET:demo-only-session-secret-not-for-production \
  > "$WORK/wrangler.log" 2>&1 &
WRANGLER_PID=$!
for _ in $(seq 1 60); do curl -fsS "http://localhost:$PORT/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://localhost:$PORT/api/health" >/dev/null || { cat "$WORK/wrangler.log"; exit 1; }

cd "$ROOT"
node demo/record.mjs "http://localhost:$PORT" "$WORK/in/calls.zip" "$WORK/video"

short="$(ls "$WORK"/video/short/*.webm)"
long="$(ls "$WORK"/video/walkthrough/*.webm)"
mkdir -p assets docs
# GIF: 960 px wide, 8 fps, one shared palette; keeps it well under 5 MB.
ffmpeg -loglevel error -y -i "$short" -vf "fps=8,scale=960:-1:flags=lanczos,palettegen=max_colors=96" "$WORK/palette.png"
ffmpeg -loglevel error -y -i "$short" -i "$WORK/palette.png" \
  -lavfi "fps=8,scale=960:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5" assets/demo.gif
ffmpeg -loglevel error -y -i "$long" -c:v libx264 -preset slow -crf 30 -pix_fmt yuv420p \
  -movflags +faststart -an docs/walkthrough.mp4
ls -la assets/demo.gif assets/demo.png docs/walkthrough.mp4
