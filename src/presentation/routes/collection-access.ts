/**
 * Collection Access Routes — the admin's per-user collection grants.
 *
 * The priority admin page: which members of the space may read which
 * collections. A collection with no grants is open to the whole tenant; the
 * first grant restricts it to exactly the listed users. These routes read and
 * write those grants, and the collection read routes enforce them (see
 * `application/tenancy/collection-access.ts`), so a restricted collection
 * disappears from both the Data page and the chat source picker.
 *
 * Every route is gated to a tenant admin (ADMIN or OWNER) acting on their own
 * tenant. The caller's role is re-read from PostgreSQL by `resolveCallerScope`,
 * never trusted from the token alone.
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import type { TenantPort } from "./route-deps";
import { resolveAdminScope, scopeDepsFor } from "../../application/tenancy/caller-scope";
import {
  indexCollectionAccess,
  canonicalCollectionName,
} from "../../application/tenancy/collection-access";
import { denialResponse } from "../http/denial";
import { STATUS_BY_CODE } from "../http/errors";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import { collectionAccess } from "../../infrastructure/persistence/repositories/collection-access-repository";
import { isSuperAdminEmail } from "../middleware/super-admin";

export function createCollectionAccessRoutes(app: DecoratedApp, weaviateService: TenantPort) {
  const scopeDeps = scopeDepsFor(weaviateService);

  // The accounts of the caller's tenant — the columns of the access matrix.
  const r1 = app.get("/admin/tenant/users", async ({ headers, set }) => {
    try {
      const scoped = await resolveAdminScope(
        { authorization: headers.authorization, action: "read" },
        scopeDeps,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);
      const { tenantId } = scoped.scope;

      const users = await accounts.listByTenant(tenantId);
      return {
        success: true,
        tenant_id: tenantId,
        users: users.map((u) => ({ ...u, locked: isSuperAdminEmail(u.email) })),
      };
    } catch (error) {
      set.status = STATUS_BY_CODE.internal;
      return { success: false, error: String(error), users: [] };
    }
  });

  // The tenant's collections, each with the users allowed to read it.
  const r2 = r1.get("/admin/collections/access", async ({ headers, set }) => {
    try {
      const scoped = await resolveAdminScope(
        { authorization: headers.authorization, action: "read" },
        scopeDeps,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);
      const { tenantId } = scoped.scope;

      const [rawCollections, grants] = await Promise.all([
        weaviateService.getTenantCollections(tenantId),
        collectionAccess.listByTenant(tenantId),
      ]);
      const byCollection = indexCollectionAccess(grants);

      const collections = rawCollections.map((col) => {
        const name = canonicalCollectionName(col);
        const allowed = byCollection.get(name);
        return {
          name,
          display_name: col.name || name,
          record_count: col.record_count || 0,
          status: col.status,
          // No grants recorded → open to the whole tenant.
          restricted: Boolean(allowed),
          allowedUserIds: allowed ? [...allowed] : [],
        };
      });

      return { success: true, tenant_id: tenantId, collections };
    } catch (error) {
      set.status = STATUS_BY_CODE.internal;
      return { success: false, error: String(error), collections: [] };
    }
  });

  // Replace one collection's allow-list. An empty list reopens it to the tenant.
  const r3 = r2.put(
    "/admin/collections/:name/access",
    async ({ params, body, headers, set }) => {
      try {
        const scoped = await resolveAdminScope(
          { authorization: headers.authorization, action: "write" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);
        const { tenantId } = scoped.scope;
        const name = params.name;

        // The collection must be registered to this tenant — a name from another
        // tenant (or one that does not exist) is a 404, not a grant target.
        const rawCollections = await weaviateService.getTenantCollections(tenantId);
        if (!rawCollections.some((col) => canonicalCollectionName(col) === name)) {
          set.status = STATUS_BY_CODE.not_found;
          return { success: false, error: "Collection not found" };
        }

        // Only accounts of this tenant may be granted; dedupe so the unique
        // (tenant, collection, user) constraint cannot be violated.
        const tenantUsers = await accounts.listByTenant(tenantId);
        const memberIds = new Set(tenantUsers.map((u) => u.id));
        const requested = [...new Set(body.userIds)];
        const invalid = requested.filter((id) => !memberIds.has(id));
        if (invalid.length > 0) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { success: false, error: "Some users do not belong to this tenant" };
        }

        await collectionAccess.replaceForCollection(tenantId, name, requested);
        return { success: true, name, allowedUserIds: requested, restricted: requested.length > 0 };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error) };
      }
    },
    {
      params: t.Object({ name: t.String() }),
      body: t.Object({ userIds: t.Array(t.String()) }),
    },
  );

  return r3;
}
