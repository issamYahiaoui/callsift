#!/usr/bin/env bash
# Checks the `obs` profile end to end, after `make obs-demo` and `make obs-eval`:
# Grafana serves the provisioned dashboard, and Prometheus holds every metric it
# draws, derived by the collector from the Worker's GenAI spans and the eval events.
# Fails on the first missing metric.
#
#   scripts/obs-check.sh [grafana-url]
set -euo pipefail

GRAFANA="${1:-http://localhost:3000}"
GRAFANA="${GRAFANA%/}"
AUTH="admin:admin"

fail() { echo "OBS FAIL: $*" >&2; exit 1; }

curl -fsS -u "$AUTH" "$GRAFANA/api/dashboards/uid/callsift" >/dev/null ||
  fail "the callsift dashboard is not provisioned"
echo "ok: dashboard provisioned"

# expect <PromQL> <what it shows>: the query must return at least one series.
expect() {
  local n=0
  for _ in $(seq 1 20); do
    n=$(curl -fsS -u "$AUTH" -G "$GRAFANA/api/datasources/proxy/uid/prometheus/api/v1/query" \
      --data-urlencode "query=$1" | jq '.data.result | length')
    [[ "$n" -gt 0 ]] && { echo "ok: $2"; return 0; }
    sleep 3
  done
  fail "$2: no series for $1"
}

API='service_name="callsift-api"'
expect "gen_ai_client_operation_duration_seconds_count{$API,gen_ai_operation_name=\"chat\"}" \
  "model call duration (chat)"
expect "gen_ai_client_operation_duration_seconds_count{$API,gen_ai_operation_name=\"transcribe\"}" \
  "model call duration (transcribe)"
expect "gen_ai_client_token_usage_sum{$API,gen_ai_token_type=\"input\"}" "input tokens"
expect "gen_ai_client_token_usage_sum{$API,gen_ai_token_type=\"output\"}" "output tokens"
expect "callsift_gen_ai_cost_total{$API}" "cost"
expect 'traces_spanmetrics_latency_count{service="callsift-api",span_kind="SPAN_KIND_SERVER"}' \
  "request latency"
# The batch Workflow from obs-demo: each step is a trace of its own (src/telemetry.ts).
for step in plan "batch-audio:collect:0" finalize; do
  expect "traces_spanmetrics_latency_count{service=\"callsift-api\",span_name=\"workflow.step $step\"}" \
    "batch Workflow step trace ($step)"
done
expect 'callsift_eval_score_ratio{gen_ai_evaluation_name="probe.all_fields",callsift_eval_variant="fused"}' \
  "probe accuracy from gen_ai.evaluation.result events"
echo "obs: every dashboard metric is present"
