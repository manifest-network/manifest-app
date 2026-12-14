# syntax=docker.io/docker/dockerfile:1

# Pinned by digest; Dependabot proposes updates. Same Bun version as CI (bun-version in the
# workflows): Bun 1.4 breaks the test suite, so .github/dependabot.yml holds this image below
# 1.4 too. Both pins move together.
FROM oven/bun:1.3.14-slim@sha256:d56a2534ffd262e92c12fd3249d3924d296d97086da773f821d7d0477435ea04 AS base

# Install dependencies only when needed
FROM base AS deps
WORKDIR /app

RUN apt update && apt install -y --no-install-recommends build-essential python3

# Install exactly what bun.lock lists; fail if it is out of date with package.json.
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile


# Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# CI writes a .env with per-environment build-time defaults; a local build without
# one gets an empty file so next build still succeeds. NEXT_PUBLIC_* values passed
# at container start override the defaults via docker-entrypoint.mjs.
RUN touch .env

# Next.js collects completely anonymous telemetry data about general usage.
# Learn more here: https://nextjs.org/telemetry
# Uncomment the following line in case you want to disable telemetry during the build.
ENV NEXT_TELEMETRY_DISABLED=1

# .git is not in the build context (.dockerignore), so the commit that goes into the
# version string arrives as a build arg (scripts/update-version.js).
ARG GIT_COMMIT
RUN bun run build-release

# Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

ARG GIT_COMMIT=unknown
ENV APP_GIT_COMMIT=${GIT_COMMIT}
ENV NODE_ENV=production
# Uncomment the following line in case you want to disable telemetry during runtime.
ENV NEXT_TELEMETRY_DISABLED=1

# The image is Debian trixie, which has no addgroup/adduser.
RUN groupadd --system --gid 1001 nodejs
RUN useradd --system --uid 1001 --gid nodejs nextjs

# public/ stays root-owned. env-config.js and release.json are symlinks into /tmp, where
# docker-entrypoint.mjs writes the runtime config and release marker, so the container can
# run with a read-only root filesystem: only /tmp has to be writable.
COPY --from=builder /app/public ./public
RUN ln -sf /tmp/env-config.js /app/public/env-config.js \
 && ln -sf /tmp/release.json /app/public/release.json

# Copy the entrypoint and healthcheck scripts
COPY --from=builder /app/docker-entrypoint.mjs ./docker-entrypoint.mjs
COPY --from=builder /app/healthcheck.mjs ./healthcheck.mjs

# Automatically leverage output traces to reduce image size
# https://nextjs.org/docs/advanced-features/output-file-tracing
# Root-owned like public/, so the runtime user can't rewrite the JS it serves. Every page is
# static and images use a custom loader, so the server never writes under .next.
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

USER nextjs

EXPOSE 3000

ENV PORT=3000

# server.js is created by next build from the standalone output
# https://nextjs.org/docs/pages/api-reference/next-config-js/output
ENV HOSTNAME="0.0.0.0"
CMD ["bun", "docker-entrypoint.mjs"]
