#!/usr/bin/env bash
# Smoke test for a deployed (or local) Callsift: the dashboard loads, the API is
# healthy, the public playground and walkthrough video are served and, when demo
# credentials are given, one clip is classified end to end into the 9-field contract.
# Fails loudly on the first broken check.
#
#   scripts/smoke.sh https://callsift.example.workers.dev
#   SMOKE_USER=demo SMOKE_PASS=... scripts/smoke.sh http://localhost:8787
set -euo pipefail

BASE="${1:?usage: scripts/smoke.sh <base-url>}"
BASE="${BASE%/}"
CLIP="$(dirname "$0")/../eval/fixtures/spoken_injection.ogg"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
retry() { for i in 1 2 3 4 5; do "$@" && return 0; sleep $((i * 3)); done; return 1; }

echo "smoke: $BASE"
retry curl -fsS -o /dev/null "$BASE/" || fail "dashboard did not load"
health="$(retry curl -fsS "$BASE/api/health")" || fail "/api/health unreachable"
echo "$health" | grep -q '"ok":true' || fail "/api/health not ok: $health"
echo "ok: dashboard and /api/health"

# The public playground: static, no sign-in. The page, its script bundle and the sample clip.
page="$(retry curl -fsS "$BASE/playground")" || fail "/playground did not load"
echo "$page" | grep -q 'Run the fusion rules' || fail "/playground is not the playground page"
type="$(curl -fsS -o /dev/null -w '%{content_type}' "$BASE/playground/sample-call-6kbps.ogg")" ||
  fail "the playground sample clip is missing"
[[ "$type" == audio/ogg* ]] || fail "the playground sample clip is served as '$type', not audio/ogg"
echo "ok: /playground and its sample clip"

# The walkthrough video, public like the playground and linked from the sign-in page.
code_type="$(retry curl -fsS -o /dev/null -w '%{http_code} %{content_type}' "$BASE/walkthrough.mp4")" ||
  fail "/walkthrough.mp4 did not load"
[[ "$code_type" == "200 video/mp4"* ]] || fail "/walkthrough.mp4 answered '$code_type', not 200 video/mp4"
echo "ok: /walkthrough.mp4"

if [[ -z "${SMOKE_USER:-}" || -z "${SMOKE_PASS:-}" ]]; then
  echo "skip: SMOKE_USER/SMOKE_PASS not set, not exercising /api/analyze-one"
  exit 0
fi

code="$(curl -sS -o /dev/null -w '%{http_code}' -c "$JAR" -H 'content-type: application/json' \
  --data "{\"username\":\"$SMOKE_USER\",\"password\":\"$SMOKE_PASS\"}" "$BASE/api/login")"
[[ "$code" == "204" ]] || fail "login returned $code"

out="$(curl -fsS -b "$JAR" --data-binary "@$CLIP" -H 'content-type: audio/ogg' \
  "$BASE/api/analyze-one?name=smoke.ogg")" || fail "analyze-one failed"
for field in emotional_tone emotional_intensity background_noise_present background_noise_type \
  background_noise_severity audio_quality speaker_overlap_present long_silence_present confidence; do
  echo "$out" | grep -q "\"$field\"" || fail "result is missing $field: ${out:0:300}"
done
echo "ok: analyze-one returned all nine fields"
