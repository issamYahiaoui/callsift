# syntax=docker/dockerfile:1
#
# Local stack in one container: the dashboard built as a static export and the
# Worker served by wrangler dev in local mode (workerd, local D1/R2/Workflows),
# on the deterministic fake engines. This is a development image: production runs
# on Cloudflare Workers and is deployed by the release workflow.
FROM node:22-bookworm-slim
WORKDIR /app
ENV WRANGLER_SEND_METRICS=false CI=true
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY packages packages
COPY apps/web apps/web
COPY apps/api apps/api
RUN npm run build
WORKDIR /app/apps/api
RUN npx wrangler d1 migrations apply callsift-db --local
EXPOSE 8787
# Credentials come from the environment (docker-compose.yml); .dev.vars is not copied.
CMD ["sh", "-c", "exec npx wrangler dev --local --ip 0.0.0.0 --port 8787 --var ENGINE_MODE:${ENGINE_MODE:-fake} --var AUTH_USERNAME:${AUTH_USERNAME:-demo} --var AUTH_PASSWORD:${AUTH_PASSWORD:-change-me} --var SESSION_SECRET:${SESSION_SECRET:-change-me-to-a-long-random-string}"]
