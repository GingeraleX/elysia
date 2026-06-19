/**
 * Public diagnostics — the two endpoints an operator or a client bootstrap
 * hits before authenticating.
 *
 * Both are read-only and answer questions about the deployment itself: "which
 * endpoints exist" and "is the data layer answering".
 *
 * The route inventory is not maintained here. It used to be a hand-written
 * subset of about forty paths that had drifted from the ~115 the app actually
 * served: whole groups (theme, presets, agents, evaluation, feedback, audit,
 * model library, runtime control) were missing, and the payload advertised
 * `version: "1.0.0"` while the repository was at 0.9.0. The census now arrives
 * as a parameter, built from `ROUTE_PATHS` in the registry — the same
 * declaration the parity suite mounts each factory against and the composition
 * root refuses to boot without, so the listing cannot drift from what is served.
 */
import type { DecoratedApp } from "../../app/base";
import type { ClientPort } from "./route-deps";
import { STATUS_BY_CODE } from "../http/errors";
import { APP_VERSION } from "../../domain/app-version";

/** One registry group's routes, as `METHOD /path`. */
export interface RouteCensusGroup {
  readonly group: string;
  readonly routes: readonly string[];
}

/**
 * What the app serves, grouped the way the registry groups it.
 *
 * `unregistered` is enumerated rather than omitted: the CORS preflights are real
 * routes that no factory owns, and a reader comparing the census against
 * `app.routes` should not have to guess why two entries differ.
 */
export interface RouteCensus {
  readonly groups: readonly RouteCensusGroup[];
  readonly unregistered: readonly string[];
  /** Total declared routes, excluding `unregistered`. */
  readonly count: number;
}

// Chained factories cannot declare `DecoratedApp` as their return type: Elysia's
// `Routes`/`Metadata` generics are invariant, so the chained value is not
// assignable back to the un-chained one. Inference keeps the route literals.
export function createPublicDiagnosticRoutes(
  app: DecoratedApp,
  weaviateService: ClientPort,
  census: RouteCensus,
) {
  return (
    app
      // List all registered routes
      .get("/api/routes", async () => {
        return {
          success: true,
          timestamp: new Date().toISOString(),
          version: APP_VERSION,
          count: census.count,
          routes: Object.fromEntries(census.groups.map((entry) => [entry.group, entry.routes])),
          unregistered: census.unregistered,
          info: {
            // The process is Bun. Reporting Node.js sent an operator debugging a
            // runtime difference to the wrong place.
            backend: "Elysia on Bun",
            authentication: "PostgreSQL (users, sessions)",
            data_storage: "Weaviate (everything else)",
            embeddings: "Local Transformers (@huggingface/transformers)",
            multi_tenancy: "Enabled (automatic filtering)",
          },
        };
      })

      // Health check endpoint
      .get("/api/health", async ({ set }) => {
        try {
          // Check Weaviate
          await weaviateService.waitForWeaviate(2, 500);

          return {
            success: true,
            status: "healthy",
            services: {
              backend: "running",
              weaviate: "running",
              database: "postgresql",
            },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          set.status = STATUS_BY_CODE.unavailable;
          return {
            success: false,
            status: "unhealthy",
            services: {
              backend: "running",
              weaviate: "not responding",
              database: "postgresql",
            },
            error: error instanceof Error ? error.message : "Unknown error",
            timestamp: new Date().toISOString(),
          };
        }
      })
  );
}
