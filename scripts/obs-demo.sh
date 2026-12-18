#!/usr/bin/env bash
# Demo traffic for the `obs` profile: signs in, sends the bundled clips through
# /api/analyze-one a few times, then runs one dashboard batch of two clips through
# the batch Workflow, so the Grafana dashboard has calls, tokens, cost and errors to
# show and Tempo has one trace per Workflow step. With the default fake engines this
# spends nothing.
#
#   make obs            # in one terminal
#   make obs-demo       # in another; then open http://localhost:3000
set -euo pipefail

BASE="${CALLSIFT_URL:-http://localhost:8787}"
BASE="${BASE%/}"
ROUNDS="${ROUNDS:-3}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLIPS=(
  "$ROOT/apps/web/public/playground/sample-call.ogg"
  "$ROOT/apps/web/public/playground/sample-call-6kbps.ogg"
  "$ROOT/eval/fixtures/spoken_injection.ogg"
)
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

login=$(jq -cn --arg u "${AUTH_USERNAME:-demo}" --arg p "${AUTH_PASSWORD:-change-me}" \
  '{username: $u, password: $p}')
code=$(curl -sS -o /dev/null -w '%{http_code}' -c "$JAR" -H 'content-type: application/json' \
  -d "$login" "$BASE/api/login")
[[ "$code" == 204 ]] || { echo "sign-in failed ($code); set AUTH_USERNAME and AUTH_PASSWORD" >&2; exit 1; }

for round in $(seq 1 "$ROUNDS"); do
  for clip in "${CLIPS[@]}"; do
    name="$(basename "$clip")"
    status=$(curl -sS -o /dev/null -w '%{http_code}' -b "$JAR" \
      -H 'content-type: audio/ogg' --data-binary "@$clip" \
      "$BASE/api/analyze-one?name=$name")
    echo "round $round $name: HTTP $status"
  done
done
echo "sent $((ROUNDS * ${#CLIPS[@]})) clips"

# One batch of two clips through the Workflow: create, upload, start, wait.
BATCH_CLIPS=("${CLIPS[0]}" "${CLIPS[2]}")
offer=$(for clip in "${BATCH_CLIPS[@]}"; do
  jq -cn --arg n "$(basename "$clip")" --argjson s "$(wc -c < "$clip")" '{name: $n, size: $s}'
done | jq -cs '{files: .}')
batch=$(curl -fsS -b "$JAR" -H 'content-type: application/json' -d "$offer" "$BASE/api/batches" |
  jq -r .batch_id)
for clip in "${BATCH_CLIPS[@]}"; do
  curl -fsS -o /dev/null -b "$JAR" -X PUT -H 'content-type: application/octet-stream' \
    --data-binary "@$clip" "$BASE/api/batches/$batch/files/$(basename "$clip")"
done
curl -fsS -o /dev/null -b "$JAR" -X POST -H 'content-type: application/json' \
  "$BASE/api/batches/$batch/start"
for _ in $(seq 1 60); do
  status=$(curl -fsS -b "$JAR" "$BASE/api/batches/$batch" | jq -r .batch.status)
  [[ "$status" == done || "$status" == done_with_errors || "$status" == failed ]] && break
  sleep 2
done
echo "batch $batch: $status"
[[ "$status" == done ]] || { echo "the demo batch did not finish cleanly" >&2; exit 1; }
echo "the dashboard is on http://localhost:3000"
