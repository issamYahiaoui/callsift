# Thin wrapper over the npm scripts, uv and ruff. Needs Node 22, npm and uv.
.PHONY: install dev dev-web lint format typecheck test check stats stats-check bench demo leak-scan

RUFF := uvx ruff@0.16.9
SIDECAR := cd apps/api/sidecar &&

install:
	npm ci
	$(SIDECAR) uv sync --locked

# The Worker on the fake engines with the built dashboard: http://localhost:8787
dev:
	npm run build
	npm run db:apply:local --workspace @callsift/api
	npm run dev:api

# Next.js dev server for UI work (run `make dev` alongside for the API).
dev-web:
	npm run dev:web

lint:
	npm run lint
	$(RUFF) check .
	$(RUFF) format --check .

format:
	npm run format
	$(RUFF) format .
	$(RUFF) check --fix .

typecheck:
	npm run typecheck
	$(SIDECAR) uv run --locked pyright

test:
	npm run test
	$(SIDECAR) uv run --locked pytest -q

check: lint typecheck test

# "By the numbers" (STANDARDS 4.13): measure and rewrite the README table.
stats:
	node scripts/stats.mjs

stats-check:
	node scripts/stats.mjs --check

# Processing overhead per call against fakes with a fixed delay -> bench/results.json
bench:
	npx tsx apps/api/bench/overhead.ts
	node scripts/stats.mjs

demo:
	npm run demo

leak-scan:
	scripts/leak-scan.sh
