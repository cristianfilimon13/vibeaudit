# Base image pinned by digest for reproducible builds + deterministic rollback.
# To bump: docker pull node:24-alpine && docker inspect node:24-alpine \
#   --format '{{index .RepoDigests 0}}'
FROM node:24-alpine@sha256:156b55f92e98ccd5ef49578a8cea0df4679826564bad1c9d4ef04462b9f0ded6 AS base

# --- Dependencies ---
FROM base AS deps
WORKDIR /app
RUN apk add --no-cache git openssh-client
# .npmrc comes with the lockfile, so `npm ci` has the settings of a checkout
# (engine-strict).
COPY package.json package-lock.json .npmrc ./
# --ignore-scripts skips the `prisma generate` postinstall hook here;
# the builder stage runs it explicitly once prisma/ is copied.
RUN npm ci --ignore-scripts

# --- Production dependencies (the worker's node_modules) ---
# No devDependencies: the worker runs src/ through tsx, which is a dependency.
# tests/unit/worker-runtime-imports.test.ts checks that the worker imports no
# dev dependency.
FROM base AS prod-deps
WORKDIR /app
RUN apk add --no-cache git openssh-client
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts

# --- Builder ---
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Placeholders so `next build` and `prisma generate` succeed at build time.
# Real values come from .env.production at runtime.
ENV DATABASE_URL=postgresql://placeholder:placeholder@127.0.0.1:5432/placeholder
ENV AUTH_SECRET=build-placeholder-secret-min-32-chars-1234
ENV NEXT_PUBLIC_APP_URL=http://127.0.0.1:3135

RUN npx prisma generate
RUN npm run build

# --- Migrator (prisma migrate deploy + seed against the instance DB) ---
FROM base AS migrator
WORKDIR /app
RUN apk add --no-cache openssl
COPY --from=deps /app/node_modules ./node_modules
COPY prisma ./prisma
COPY prisma.config.ts ./
COPY package.json ./
# `prisma db seed` runs prisma/seed.ts through tsx. The seed imports the
# generated client and the checklist catalog loader from src/, with the `@/`
# paths from tsconfig.json.
COPY --from=builder /app/src ./src
COPY --from=builder /app/tsconfig.json ./tsconfig.json
# Bakes the schema/query engine binaries into the image at build time — the
# migrator runs on the `internal` network at runtime (no egress), so it can't
# fetch them from binaries.prisma.sh on demand.
RUN npx prisma generate
# The node user of the base image. The migrator mounts no volume, so its uid
# owns no file the other services read.
USER node
CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

# --- Runtime base (shared by web and worker) ---
# Both the web routes (detect-phases, generate-one, rescan …) and the worker
# run the audit CLIs, so both images carry them, plus git (clones, filesystem
# working copies) and ripgrep. libgcc + libstdc++ are what the native Claude Code
# binary needs on musl.
FROM base AS runtime-base

# The two CLIs install from their own manifest and lockfile (docker/agent-clis),
# at the versions the audit engine is tested with. The version is in that
# package.json only. A bump changes it and regenerates the lockfile in one
# commit; check it with `claude --version` and `codex --version`.
# --ignore-scripts runs no install script. Claude Code needs its postinstall:
# it puts the native binary for the platform in place of the `claude` stub. So
# `npm rebuild` runs that script, for that package only.
COPY docker/agent-clis/package.json docker/agent-clis/package-lock.json /opt/agent-clis/
RUN apk add --no-cache git ripgrep openssh-client libgcc libstdc++ \
  && cd /opt/agent-clis \
  && npm ci --ignore-scripts --no-fund --no-audit \
  && npm rebuild @anthropic-ai/claude-code \
  && npm cache clean --force

# One app user for both images (uid/gid 1001), so the shared volumes are
# writable from web and worker alike. The CLI login and the clones live under
# /var/lib/vibeaudit; docker-compose.prod.yml mounts a volume on each directory,
# and a fresh named volume takes the owner and mode of the directory below it.
# The two CLI directories hold login credentials, hence 0700.
RUN addgroup -S -g 1001 vibeaudit \
  && adduser -S -D -u 1001 -G vibeaudit -h /home/vibeaudit vibeaudit \
  && mkdir -p /var/lib/vibeaudit/claude /var/lib/vibeaudit/codex /var/lib/vibeaudit/clones \
  && chown -R vibeaudit:vibeaudit /var/lib/vibeaudit \
  && chmod 0700 /var/lib/vibeaudit/claude /var/lib/vibeaudit/codex

ENV CLAUDE_CONFIG_DIR=/var/lib/vibeaudit/claude \
    CODEX_HOME=/var/lib/vibeaudit/codex \
    CLONE_BASE_DIR=/var/lib/vibeaudit/clones
# Alpine: Claude Code uses the system ripgrep (its bundled one is glibc-only).
# The CLI is root-owned and version-pinned, so its auto-updater stays off.
ENV USE_BUILTIN_RIPGREP=0 \
    DISABLE_AUTOUPDATER=1
# `claude` and `codex` resolve by name from the CLIs' bin directory.
ENV PATH="/opt/agent-clis/node_modules/.bin:${PATH}"

# --- Runner (web) ---
FROM runtime-base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3135
ENV HOSTNAME=0.0.0.0

# curl powers the container HEALTHCHECK below (liveness probe against /api/health).
RUN apk add --no-cache curl

# Next.js standalone output
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# Prisma client + schema (runtime needs the engine + schema for adapter-pg)
COPY --from=builder /app/src/generated ./src/generated
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts

RUN rm -f ./.env

USER vibeaudit
EXPOSE 3135

# Liveness probe — the default /api/health returns a cheap 200 with no I/O, so a
# DB/Redis blip won't restart-loop the container (readiness draining is the LB's
# job via /api/health?ready=1).
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD curl -f http://localhost:3135/api/health || exit 1

CMD ["node", "server.js"]

# --- Worker (BullMQ background jobs) ---
FROM runtime-base AS worker
WORKDIR /app

ENV NODE_ENV=production

# The pinned Opengrep binary at /usr/local/bin/opengrep. The
# script picks the musl build for this arch and refuses anything whose sha256
# differs from the pin. Copied on its own, early, so this ~50 MB download layer
# is rebuilt only when the pin changes, not on every source change. curl is
# needed only for the download and leaves in the same layer.
COPY scripts/checklist/install-opengrep.sh /tmp/install-opengrep.sh
RUN apk add --no-cache --virtual .opengrep-fetch curl \
  && sh /tmp/install-opengrep.sh --prefix /usr/local/bin \
  && apk del .opengrep-fetch \
  && rm /tmp/install-opengrep.sh

# Worker runs ts source via tsx — needs the production deps + src + scripts
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/src ./src
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/package.json ./package.json

RUN rm -f ./.env

USER vibeaudit
CMD ["npx", "tsx", "scripts/worker.ts"]
