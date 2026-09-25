/**
 * The composition root.
 *
 * `createApp()` builds the decorated base, mounts the route groups and proves
 * the mount against the declared inventory. It holds no handler of its own: the
 * bootstrap routes live in `routes/init.ts`, the tenant-configuration routes in
 * `routes/user-config.ts`, the public diagnostics in
 * `routes/public-diagnostics.ts`, and the two sockets in `ws/`.
 *
 * Two properties are load-bearing and were made explicit here:
 *
 *   1. **Importing this module has no side effects.** It used to validate the
 *      environment and construct `WeaviateService` at module scope, so a
 *      type-only import (Eden) or a test fixture built a database client.
 *      Validation and construction now happen inside `createApp()`.
 *   2. **Every group is mounted through one registry** (`ROUTE_FACTORIES`), and
 *      the same registry drives the parity test. There is no second, inline
 *      place where a route can be registered — the shape that produced five
 *      silently duplicate handlers.
 */
import { WeaviateService } from "../infrastructure/weaviate/service";
import type { DecoratedApp, CreateAppDeps } from "./base";
import { createBase, resolveJwtSecret } from "./base";
import { RuntimeState } from "../infrastructure/inference/runtime/runtime-state";
import { ROUTE_FACTORIES, ROUTE_PATHS, type MergedRoutes } from "../presentation/routes/registry";
import { logWarn } from "../shared/pipeline-logger";

export type { CreateAppDeps, DecoratedApp };
export { createBase };

/**
 * Build the application graph. Route registration is the only side effect:
 * importing this module never opens a port, so tests and Eden's type-only
 * import can use it without starting a server.
 */
export function createApp(deps: CreateAppDeps = {}) {
  // One data layer per application: the caller may inject one (tests do), and
  // otherwise this call is the only place a client is built.
  const weaviateService = deps.weaviateService ?? new WeaviateService();
  // One runtime state per application: the routes that mutate it (mode, stack,
  // model swaps) and the sockets that read it share this instance. It used to be
  // module-level in `routes/api.ts`, which made services import a route module.
  const runtime = deps.runtime ?? new RuntimeState();

  const base = createBase(resolveJwtSecret());
  // Typed as the un-chained base: every route, auth included, is added by a
  // factory below. The literals live in the factories' return types, which is
  // what `MergedRoutes` collects — annotating the accumulated value would drop
  // them, because Elysia's route generic does not widen.
  const app: DecoratedApp = base;

  // One registry, two consumers: this loop mounts the groups, and the
  // route-parity test iterates the same keys so a group cannot be typed here and
  // left unchecked there. The factories mutate `app` in place; their chained
  // return type is the only place the route literals survive, which is what
  // `MergedRoutes` collects for Eden.
  try {
    for (const factory of Object.values(ROUTE_FACTORIES)) {
      factory({ app, weaviateService, runtime, chatTurn: deps.chatTurn });
    }
  } catch (e) {
    logWarn("Failed to load routes:", e);
  }

  // Fail fast on drift between the declared route list and what actually
  // mounted. The list is what the parity test enforces; if it and the runtime
  // disagree in development, the next boot must not hide it. Production only
  // warns: taking the server down over a stale declaration is worse than serving
  // with a warning.
  {
    const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    const declared = Object.values(ROUTE_PATHS).flat();
    const missing = declared.filter((route) => !registered.has(route));
    if (missing.length > 0) {
      const message = `Route registry declares ${missing.length} route(s) that did not mount: ${missing.join(", ")}`;
      if (process.env.NODE_ENV === "production") logWarn(message);
      else throw new Error(message);
    }
  }

  return app as typeof app & MergedRoutes;
}

/** The concrete application type. Eden imports this type, never the runtime. */
export type App = ReturnType<typeof createApp>;
