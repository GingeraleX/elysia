/**
 * POST /collections/:user_id/:collectionName/process — mark a collection as
 * processed.
 *
 * The path names a user; the credential decides whether it may, the same rule
 * the import start endpoint applies.
 */
import type { DecoratedApp } from "../../../app/base";
import type { TenantPort } from "../route-deps";
import { logInfo, logError } from "../../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../../http/errors";
import { denialResponse } from "../../http/denial";
import { resolveCallerScope, scopeDepsFor } from "../../../application/tenancy/caller-scope";

export default function createImportProcessRoutes(app: DecoratedApp, weaviateService: TenantPort) {
  return (
    app
      // ========================================
      // MARK COLLECTION AS PROCESSED
      // ========================================
      .post("/collections/:user_id/:collectionName/process", async ({ params, headers, set }) => {
        try {
          const { user_id: userId, collectionName } = params;

          // The path names a user; the credential decides whether it may. The tenant
          // used to come from that path id — `user.tenantId || userId` — so naming a
          // user was enough to address their tenant, and the fallback could even turn
          // a user id into a tenant id when the column was empty.
          const scoped = await resolveCallerScope(
            { authorization: headers.authorization, claimedUserId: userId, action: "write" },
            scopeDepsFor(weaviateService),
          );
          if (!scoped.ok) return denialResponse(scoped.denial);

          const tenantId = scoped.scope.tenantId;
          if (!tenantId) {
            // An unresolvable scope refuses rather than falling back to the path id.
            logError(`❌ Caller ${scoped.scope.userId || "(anonymous)"} has no tenant`);
            return denialResponse("forbidden", "Caller has no tenant");
          }

          // Collection metadata is managed in Weaviate via WeaviateService
          // Just acknowledge the discard action
          logInfo(`✅ Collection ${collectionName} marked as processed for tenant ${tenantId}`);

          return { success: true };
        } catch (error) {
          logError("[process-collection] Error:", error);
          set.status = STATUS_BY_CODE.internal;
          return { success: false, error: "Internal server error" };
        }
      })
  );
}
