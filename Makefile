# Thin wrapper over the pnpm scripts, uv and ruff. Needs Node 22, pnpm (corepack enable) and uv.
.PHONY: install dev dev-web obs obs-demo obs-eval obs-check lint format typecheck test e2e check stats stats-check image-size bench demo leak-scan

RUFF := uvx ruff@0.16.9
SIDECAR := cd apps/api/sidecar &&

install:
	pnpm install --frozen-lockfile
	$(SIDECAR) uv sync --locked

# The Worker on the fake engines with the built dashboard: http://localhost:8787
dev:
	pnpm build
	pnpm --filter @callsift/api db:apply:local
	pnpm dev:api

# Next.js dev server for UI work (run `make dev` alongside for the API).
dev-web:
	pnpm dev:web

# The compose stack plus Grafana/Tempo/Loki (grafana/otel-lgtm) on http://localhost:3000,
# with the Worker exporting traces to it. Telemetry is off in every other target.
obs:
	OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318 docker compose --profile obs up --build

# With `make obs` running: send the bundled clips through the Worker (fake engines,
# no spend), so the dashboard has calls, tokens and cost to show.
obs-demo:
	scripts/obs-demo.sh

# With `make obs` running: send the committed probe results as gen_ai.evaluation.result
# events (re-renders eval/report-probe.md, no API calls).
obs-eval:
	OTEL_EXPORTER_OTLP_ENDPOINT=$${OTEL_EXPORTER_OTLP_ENDPOINT:-http://localhost:4318} \
		uv run --no-project --python 3.12 --with-requirements eval/requirements-otel.txt \
		python eval/run_eval.py --rerender

# After obs-demo and obs-eval: the dashboard is provisioned and every metric it draws exists.
obs-check:
	scripts/obs-check.sh

lint:
	pnpm lint
	$(RUFF) check .
	$(RUFF) format --check .

format:
	pnpm format
	$(RUFF) format .
	$(RUFF) check --fix .

typecheck:
	pnpm typecheck
	$(SIDECAR) uv run --locked pyright

test:
	pnpm test
	$(SIDECAR) uv run --locked pytest -q

# The public playground in Chromium, against the static build (needs `pnpm build` and
# `pnpm exec playwright install chromium`, or PLAYWRIGHT_CHROMIUM=/path/to/chrome).
e2e:
	pnpm build
	pnpm e2e

check: lint typecheck test

# "By the numbers": measure and rewrite the README table.
stats:
	node scripts/stats.mjs

stats-check:
	node scripts/stats.mjs --check

# Sidecar image size -> stats/sidecar-image.json (run `make stats` after it).
image-size:
	docker build -t callsift-sidecar apps/api/sidecar
	node scripts/image-size.mjs callsift-sidecar

# Processing overhead per call against fakes with a fixed delay -> bench/results.json
bench:
	pnpm exec tsx apps/api/bench/overhead.ts
	node scripts/stats.mjs

demo:
	pnpm demo

leak-scan:
	scripts/leak-scan.sh
