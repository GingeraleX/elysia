# =============================================================================
# backend/Dockerfile — Multi-stage production build
#
# Stage 1 (builder): full install → Prisma generate → bun build --minify
#   The TypeScript source lives ONLY in this stage. It is discarded.
#
# Stage 2 (runner): minimal Bun image with:
#   - dist/server.js   (minified JS bundle, no .ts)
#   - node_modules/    (Linux binaries for native deps: prisma, transformers)
#   - prisma/          (schema + migrations for migrate deploy on startup)
#
# Native deps that cannot be bundled (kept as require() in the bundle):
#   @prisma/client  @huggingface/transformers  pdf-parse
#
# Password hashing uses Bun.password, so the native bcrypt binding is no
# longer built or shipped.
# =============================================================================

# ── Stage 1: Build ────────────────────────────────────────────────────────────
FROM oven/bun:1 AS builder
WORKDIR /app

# Install all deps (including devDeps — prisma CLI is a devDep)
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Generate Prisma client for Linux (query engine binary compiled here)
COPY prisma/ ./prisma/
RUN bunx prisma generate

# Copy TypeScript source (ONLY in this stage — discarded after bundle)
COPY src/ ./src/
COPY tsconfig.json ./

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
FROM oven/bun:1 AS runner
WORKDIR /app

# Install production deps (Linux native binaries for prisma and transformers)
# devDeps are excluded — prisma CLI is copied explicitly below for migrate deploy
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production

# Overlay the generated Prisma client from builder (Linux query engine binary)
# bun install --production installs @prisma/client package files but does NOT
# run prisma generate, so we must copy the generated output from Stage 1.
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

# Copy the prisma CLI binary so CMD can run `migrate deploy` on startup
# (prisma is a devDep so not included in --production install)
COPY --from=builder /app/node_modules/prisma         ./node_modules/prisma
COPY --from=builder /app/node_modules/.bin/prisma    ./node_modules/.bin/prisma

# The obfuscated bundle (no TypeScript)
COPY --from=builder /app/dist/server.js ./server.js

# Prisma schema + migrations (needed by migrate deploy at startup)
COPY --from=builder /app/prisma ./prisma

EXPOSE 3000
ENV NODE_ENV=production
ENV PORT=3000

HEALTHCHECK --interval=15s --timeout=5s --retries=5 --start-period=40s \
  CMD sh -c "if command -v curl >/dev/null 2>&1; then curl -sf http://localhost:3000/ && exit 0 || exit 1; fi; if command -v bun >/dev/null 2>&1; then bun -e \"fetch('http://localhost:3000/').then(()=>process.exit(0)).catch(()=>process.exit(1))\"; exit \$?; fi; echo 'WARN: no health tool' >&2; exit 0"

# Run migrations (idempotent — safe on every restart) then start the server
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && bun run server.js"]

