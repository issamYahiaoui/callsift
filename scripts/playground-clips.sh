#!/usr/bin/env bash
# Builds the playground's sample clips from the committed spoken-injection fixture,
# a synthetic call made for this repository. The second clip is the same call
# re-encoded at 6 kbps: libopus drops to narrowband SILK, the codec damage the
# container-level rules are there to catch.
#
#   scripts/playground-clips.sh   # needs ffmpeg with libopus
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/eval/fixtures/spoken_injection.ogg"
OUT="$ROOT/apps/web/public/playground"
mkdir -p "$OUT"
cp "$SRC" "$OUT/sample-call.ogg"
ffmpeg -loglevel error -y -i "$SRC" -ac 1 -ar 16000 -c:a libopus -b:a 6k -map_metadata -1 \
  -fflags +bitexact -flags:a +bitexact "$OUT/sample-call-6kbps.ogg"
ls -la "$OUT"
