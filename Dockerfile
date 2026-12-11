# syntax=docker/dockerfile:1
#
# Local stack in one container: the dashboard built as a static export and the
# Worker served by wrangler dev in local mode (workerd, local D1/R2/Workflows),
# on the deterministic fake engines. This is a development image: production runs
# on Cloudflare Workers and is deployed by the release workflow.
FROM node:22-bookworm-slim
WORKDIR /app
ENV WRANGLER_SEND_METRICS=false CI=true
# workerd refuses to start without system CA certificates, which the slim image lacks.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# pnpm comes from the npm registry at the version package.json pins.
RUN npm install -g pnpm@11.29.0 --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY packages packages
COPY apps/web apps/web
COPY apps/api apps/api
# The walkthrough video is served by the site; the build copies it into the export.
COPY docs/walkthrough.mp4 docs/
RUN pnpm build
WORKDIR /app/apps/api
RUN pnpm exec wrangler d1 migrations apply callsift-db --local
EXPOSE 8787
# Credentials come from the environment (docker-compose.yml); .dev.vars is not copied.
CMD ["sh", "-c", "exec pnpm exec wrangler dev --local --ip 0.0.0.0 --port 8787 --var ENGINE_MODE:${ENGINE_MODE:-fake} --var AUTH_USERNAME:${AUTH_USERNAME:-demo} --var AUTH_PASSWORD:${AUTH_PASSWORD:-change-me} --var SESSION_SECRET:${SESSION_SECRET:-change-me-to-a-long-random-string} --var OTEL_EXPORTER_OTLP_ENDPOINT:${OTEL_EXPORTER_OTLP_ENDPOINT:-}"]
