# Enviria backend — Bun + ElysiaJS API

The HTTP + WebSocket API for **Enviria**, a multi-tenant RAG service over your own
documents. TypeScript on the [Bun](https://bun.sh) runtime, using
[ElysiaJS](https://elysiajs.com) for routing and validation, Prisma/PostgreSQL for
authentication, and Weaviate for all tenant data and vectors.

This package is `@enviria/backend`, one workspace of the Enviria monorepo. It descends
from Weaviate's [Elysia](https://github.com/weaviate/elysia) project and keeps its
BSD-3-Clause license (see [LICENSE](LICENSE)). The obsolete Python `elysia` package that
used to sit beside this API has been removed — the running service is TypeScript only.
See [`../docs/elysia-vs-enviria.md`](../docs/elysia-vs-enviria.md) for how the Enviria
product relates to the upstream Elysia project and to the ElysiaJS framework (the name
collision is upstream's, not ours).

## Running it

From the monorepo root (one frozen install builds both applications):

```bash
bun install            # root Bun workspace: backend + frontend
bun run dev:backend    # watch mode on http://localhost:3000
```

Or from this directory on its own:

```bash
bun install
bun run dev            # bun run --watch src/index.ts
```

Copy [`.env.example`](.env.example) to `.env` and fill in, at minimum, `DATABASE_URL`,
`JWT_SECRET` (≥ 32 characters — startup fails if shorter) and `WEAVIATE_URL`. Every
variable is documented in [`../docs/configuration.md`](../docs/configuration.md).

## Scripts

| Script                  | Command                                                       |
| ----------------------- | ------------------------------------------------------------- |
| `bun run dev`           | watch-mode dev server (`src/index.ts`)                        |
| `bun run build`         | bundle to `dist/` (native deps kept external)                 |
| `bun run start`         | run `src/index.ts`                                            |
| `bun run typecheck`     | `tsc --noEmit`                                                |
| `bun run lint`          | `eslint src tests --max-warnings=0` (flat config, no `--ext`) |
| `bun run lint:fix`      | ESLint with `--fix`                                           |
| `bun test`              | unit tests (`tests/no-reqs` need no external services)        |
| `bun run test:coverage` | coverage report                                               |
| `bun run test:security` | `bun test --grep 'CRITICAL'` (tenant-isolation / auth tests)  |

Lint runs with `--max-warnings=0`: zero errors **and** zero warnings, with no
per-directory rule overrides or legacy-error budget.

## Layout

```
src/
  index.ts        entry point the package scripts and images invoke
  app/            composition root: base.ts (cors + jwt), app.ts (createApp + `App`),
                  server.ts (bootstrap), index.ts (the stable import surface)
  domain/         pure: no framework, no I/O
    config/       Settings, BackendConfig, FrontendConfig and their defaults
    locales/      i18n resources for system / reasoning trace text
    brain/        persona prompt and its context formatter
    graph/        graph-model, preset-validation, tool-registry
    display/      display payload types and sample payloads
    inference/    model catalogs, model registry and label resolvers
    errors.ts     ErrorCode, AppError and constructors — no HTTP status anywhere
  application/    orchestration; depends on ports, never on a concrete adapter
    chat/         chat-turn, its port, pipeline/{resolve,route,tool,answer,title,persist}
    ingestion/    the local extractor, chunkers, handlers, manager and router
    presets/ collections/ agents/ tenancy/ theme/ planning/ embeddings/
  infrastructure/ adapters
    weaviate/     WeaviateService + per-aggregate repositories behind WeaviateQueryPort
    persistence/  the single PrismaClient plus account/quota repositories
    inference/    process supervisor, model runtime, slot state
    embeddings/   provider adapters; observability/ the audit logger; web-search/ searxng
  presentation/   HTTP and socket delivery
    http/         STATUS_BY_CODE, toHttp/fail (the error → status table), json-object
    routes/       thin HTTP handlers; auth lives in routes/auth.ts
    ws/           query + process-collection sockets; middleware/ tenancy, super-admin
  shared/         pipeline-logger.ts — cross-cutting, deliberately not a fifth layer
prisma/
  schema.prisma   AUTH ONLY: User + Session (PostgreSQL)
  migrations/     Prisma migrations
mcp-server/       MCP helpers (repo-brain, weaviate-inspector)
tests/
  no-reqs/        run with no external services
  requires-env/   need a live Weaviate + PostgreSQL
```

**Thin routes, fat services.** Every input is validated with Elysia `t.*`. There is
exactly one `PrismaClient`, imported from `src/infrastructure/persistence/prisma.ts`.

## Tenancy invariants

These are correctness and security rules, not style preferences:

1. PostgreSQL stores **authentication only** (`User`, `Session`); all domain data lives
   in Weaviate. Never add non-auth models to `schema.prisma`.
2. Every Weaviate query carries a tenancy filter.
3. `tenantId` comes from the **verified JWT** — never from the request body, query or
   params.
4. No secrets in code, tests or fixtures.

## Tests

`bun:test`, TypeScript, co-located as `*.test.ts`. `tests/no-reqs/` runs without
services; `tests/requires-env/` needs a live Weaviate and PostgreSQL. Mock the Prisma
singleton and the Weaviate client — unit tests never touch real infrastructure. Security
tests are named `it("🔒 CRITICAL: …")`. Every new route or service needs a happy path,
unauthenticated (401), tenant isolation (403/404), role authorization, input validation
(400) and error propagation (503, not a stack trace).

## Contribution and licensing

Human contribution workflow, branch/commit conventions and the pull-request checklist
live in the monorepo's [`../CONTRIBUTING.md`](../CONTRIBUTING.md); agent-specific
operational rules are in [`../.github/qoder-instructions.md`](../.github/qoder-instructions.md).

BSD-3-Clause, copyright Weaviate B.V., retained from the upstream Elysia project — see
[LICENSE](LICENSE).
