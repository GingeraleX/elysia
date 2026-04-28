/**
 * Public diagnostics — the two endpoints an operator or a client bootstrap
 * hits before authenticating.
 *
 * Both are read-only and answer questions about the deployment itself: "which
 * endpoints exist" and "is the data layer answering". The route inventory in
 * `/api/routes` is hand-maintained and deliberately a *map, not a
 * specification*; `tests/no-reqs/route-parity.test.ts` drives this handler and
 * refuses to let it advertise a path that is not actually registered.
 */
import type { DecoratedApp } from "../app/base";
import type { ClientPort } from "./route-deps";
import { STATUS_BY_CODE } from "../presentation/http/errors";

// Chained factories cannot declare `DecoratedApp` as their return type: Elysia's
// `Routes`/`Metadata` generics are invariant, so the chained value is not
// assignable back to the un-chained one. Inference keeps the route literals.
export function createPublicDiagnosticRoutes(app: DecoratedApp, weaviateService: ClientPort) {
  return (
    app
      // List all registered routes
      .get("/api/routes", async () => {
        return {
          success: true,
          timestamp: new Date().toISOString(),
          routes: {
            auth: ["POST /auth/register", "POST /auth/login"],
            initialization: [
              "POST /init/user/:user_id",
              "POST /init/tree/:user_id/:conversation_id",
            ],
            collections: [
              "GET /collections/:user_id/list",
              "GET /api/collections/:user_id",
              "POST /api/import/upload",
              "POST /api/import/analyze",
              "POST /api/import/confirm",
              "POST /api/import/discard",
            ],
            dataImport: [
              "POST /api/import/start",
              "POST /api/import/analyze",
              "GET /api/import/status/:importId",
              "GET /api/import/supported-types",
            ],
            config: [
              "GET /user/config/models",
              "GET /user/config/:user_id/list",
              "GET /user/config/:user_id/:config_id",
              "GET /user/config/:user_id/:config_id/load",
              "POST /user/config/:user_id/:config_id",
              "POST /user/config/:user_id/new",
              "DELETE /user/config/:user_id/:config_id",
              "PATCH /user/config/frontend_config/:user_id",
            ],
            db: [
              "GET /db/:user_id/saved_trees",
              "GET /db/:user_id/load_tree/:conversation_id",
              "POST /db/:user_id/save_tree/:conversation_id",
              "DELETE /db/:user_id/delete_tree/:conversation_id",
            ],
            settings: [
              "GET /settings/user/:userId",
              "PATCH /settings/user/:userId",
              "GET /settings/admin/:tenantId",
              "PATCH /settings/admin/:tenantId",
              "GET /settings/owner",
              "PATCH /settings/owner",
            ],
            system: [
              "GET /system/config",
              "GET /system/config/:section",
              "PATCH /system/config/:section",
              "POST /system/config/validate",
              "GET /system/health",
              "GET /system/config/schema",
            ],
            websocket: ["WS /ws/query"],
            diagnostic: ["GET /api/routes", "GET /api/health"],
          },
          info: {
            backend: "Elysia + Node.js",
            authentication: "PostgreSQL (users, sessions)",
            data_storage: "Weaviate (everything else)",
            embeddings: "Local Transformers (@huggingface/transformers)",
            multi_tenancy: "Enabled (automatic filtering)",
            version: "1.0.0",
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
