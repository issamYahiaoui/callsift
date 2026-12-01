# Thin wrapper over the npm scripts and ruff. Python tooling: `pip install ruff==0.16.9`.
.PHONY: install dev lint format typecheck test check leak-scan

install:
	npm ci

dev:
	npm run dev:api & npm run dev:web; wait

lint:
	npm run lint
	ruff check .
	ruff format --check .

format:
	npm run format
	ruff format .
	ruff check --fix .

typecheck:
	npm run typecheck

test:
	npm run test

check: lint typecheck test

leak-scan:
	scripts/leak-scan.sh
