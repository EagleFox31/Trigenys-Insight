# syntax=docker/dockerfile:1.7
# Production image for self-hosting (VPS). Vercel does not use this file.
#
#   runner  (default): Next.js standalone server, non-root, HTTP healthcheck.
#   migrate          : one-off `payload migrate`; never runs when the server starts.
#
# Build it with capped resources, for example:
#   docker build --memory 3g --cpus 4 --build-arg NEXT_PUBLIC_SERVER_URL=https://insight.example.com -t insight .
# scripts/deploy-vps.mjs drives both targets.

ARG NODE_IMAGE=node:22-alpine
ARG PNPM_VERSION=12.6.0

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION
RUN apk add --no-cache libc6-compat \
  && corepack enable \
  && corepack prepare pnpm@${PNPM_VERSION} --activate
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Public URL inlined into the client bundle and allowed by next/image.
ARG NEXT_PUBLIC_SERVER_URL
ENV NEXT_PUBLIC_SERVER_URL=${NEXT_PUBLIC_SERVER_URL}
# Selects `output: 'standalone'` in next.config.ts (unset on Vercel).
ENV NEXT_OUTPUT=standalone
# Bounded heap so the build stays inside the container's memory cap.
ENV NODE_OPTIONS="--no-deprecation --max-old-space-size=2560"
RUN pnpm build

# Migrations need the Payload CLI and the full dependency tree, which the standalone
# output does not ship. Run it once per deploy, before the new server starts.
FROM builder AS migrate
# Same as `pnpm db:migrate`: PAYLOAD_MIGRATING selects DATABASE_URL_UNPOOLED.
ENV NODE_ENV=production \
  PAYLOAD_MIGRATING=true \
  NODE_OPTIONS="--no-deprecation --max-old-space-size=448"
USER node
CMD ["node_modules/.bin/payload", "migrate"]

FROM ${NODE_IMAGE} AS runner
WORKDIR /app
ENV NODE_ENV=production \
  NEXT_TELEMETRY_DISABLED=1 \
  PORT=3000 \
  HOSTNAME=0.0.0.0
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
USER node
EXPOSE 3000
# Any HTTP answer below 500 means the server is up (the root may redirect to a locale).
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/',{redirect:'manual'}).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"
CMD ["node", "server.js"]
