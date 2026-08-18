# =============================================================================
# backend/Dockerfile — Multi-stage production build
#
# BUILT FROM THE REPOSITORY ROOT:
#   docker build -f backend/Dockerfile -t enviria-backend:latest .
#
# The context is the workspace, not `backend/`, because `backend/package.json`
# depends on `@enviria/contracts: workspace:*` and the workspace has exactly one
# lockfile. A context of `backend/` has neither, so the install fails with
# `Workspace dependency "@enviria/contracts" not found`.
#
# Stage 1 (builder): workspace install → Prisma generate → bun build --minify
#   The TypeScript source lives ONLY in this stage. It is discarded.
#
# Stage 2 (runner): minimal Bun image with:
#   - server.js      (minified bundle, no .ts)
#   - node_modules/  (the backend workspace's deps, hoisted by bun)
#   - prisma/        (schema + migrations for migrate deploy on startup)
#
# Native deps that cannot be bundled (kept as require() in the bundle):
#   @prisma/client  @huggingface/transformers  pdf-parse
#
# Password hashing uses Bun.password, so the native bcrypt binding is no
# longer built or shipped.
# =============================================================================

# ── Stage 1: Build ────────────────────────────────────────────────────────────
FROM oven/bun:1.4.4 AS builder
WORKDIR /app

# Only manifests here: the install layer stays cached until a package.json or
# the workspace lockfile changes, not on every source edit.
COPY package.json bun.lock ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
COPY packages/contracts/package.json ./packages/contracts/

# Install the workspace (devDeps included — the prisma CLI is one of them).
RUN bun install --frozen-lockfile

# The shared contracts package is TypeScript source consumed by the bundle.
COPY packages/contracts ./packages/contracts
COPY backend/prisma ./backend/prisma
COPY backend/prisma.config.ts ./backend/prisma.config.ts

# `prisma generate` validates the datasource block, so the schema needs a URL to
# read. This one is never used: generate does not connect, and the runner gets
# the real DATABASE_URL at runtime. ARG, not ENV — it must not survive into the
# image's environment.
ARG DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build"

WORKDIR /app/backend
# Prisma 7 generates plain TypeScript into backend/generated (schema.prisma's
# generator.output) and reads the datasource URL from prisma.config.ts, which is
# therefore required before generate, not only before migration.
RUN DATABASE_URL=$DATABASE_URL bunx prisma generate

# Copy TypeScript source (ONLY in this stage — discarded after bundle)
COPY backend/src ./src
COPY backend/tsconfig.json ./

# Bundle + minify into a single obfuscated server.js
# Native packages are kept as external require() calls so their Linux
# binaries (copied via node_modules below) are resolved at runtime.
RUN bun build src/index.ts \
    --target bun \
    --outfile dist/server.js \
    --minify \
    --external "@prisma/client" \
    --external "@huggingface/transformers" \
    --external "pdf-parse"

# ── Stage 2: Runtime ──────────────────────────────────────────────────────────
# Final image has NO TypeScript source. Docker layer inspection shows only
# the minified bundle, node_modules, and prisma schema.
FROM oven/bun:1.4.4 AS runner
WORKDIR /app

# Backend workspace dependencies. devDeps are included on purpose: `prisma migrate
# deploy` runs in CMD and the prisma CLI is a devDependency upstream. They are the
# reason the image is not smaller than a production-only install would be, and
# that is a deliberate trade — the alternative is an image that cannot migrate.
COPY package.json bun.lock ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
COPY packages/contracts/package.json ./packages/contracts/
RUN bun install --frozen-lockfile --filter=@enviria/backend

# Prisma schema, its CLI config and the migration history (needed by migrate
# deploy at startup). The generated client is NOT copied: Prisma 7 emits plain
# TypeScript, and it is already inlined in dist/server.js.
COPY backend/prisma ./backend/prisma
COPY backend/prisma.config.ts ./backend/prisma.config.ts

WORKDIR /app/backend

# The obfuscated bundle (no TypeScript)
COPY --from=builder /app/backend/dist/server.js ./server.js

EXPOSE 3000
ENV NODE_ENV=production
ENV PORT=3000

HEALTHCHECK --interval=15s --timeout=5s --retries=5 --start-period=40s \
  CMD sh -c "if command -v curl >/dev/null 2>&1; then curl -sf http://localhost:3000/api/health && exit 0 || exit 1; fi; if command -v bun >/dev/null 2>&1; then bun -e \"fetch('http://localhost:3000/api/health').then(()=>process.exit(0)).catch(()=>process.exit(1))\"; exit \$?; fi; echo 'WARN: no health tool' >&2; exit 0"

# Run migrations (idempotent — safe on every restart) then start the server
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && bun run server.js"]
