/**
 * The two checks every name-addressed collection route makes.
 *
 * Both used to be closures inside the one factory that owned sixteen routes, so
 * a route could only reuse them by living in that file. They are the tenancy
 * decisions, which is exactly the code that should not be duplicated across a
 * split: `callerScope` answers "who is this and what may they touch", and
 * `collectionVisible` answers "is this name registered to that tenant" — the
 * registry lookup that replaced taking a collection name on trust.
 */
import {
  resolveCallerScope,
  scopeDepsFor,
  type ScopeResult,
} from "../../application/tenancy/caller-scope";
import type { TenantPort } from "./route-deps";

export interface CollectionGuards {
  /** The caller's scope, or the denial to answer with. */
  callerScope(
    headers: { authorization?: string } | undefined,
    claimedUserId?: string,
    action?: "read" | "write",
  ): Promise<ScopeResult>;
  /** True when the named collection is registered to that tenant. */
  collectionVisible(tenantId: string | null, collectionName: string): Promise<boolean>;
}

/**
 * Bind the guards to a tenant port.
 *
 * `TenantPort` rather than the service: resolving a caller needs two lookups,
 * and asking for them by name is what keeps a guard from growing into a second
 * place that reaches the data layer.
 */
export function createCollectionGuards(weaviateService: TenantPort): CollectionGuards {
  return {
    /**
     * These routes used to resolve the tenant of `params.user_id`, so naming
     * another tenant's owner read that tenant. The scope is the single answer:
     * a guest lands in the showcase tenant, a member in their own, and naming
     * someone else is a 403 unless the PostgreSQL row says OWNER.
     */
    async callerScope(headers, claimedUserId, action = "read") {
      return resolveCallerScope(
        { authorization: headers?.authorization, claimedUserId, action },
        scopeDepsFor(weaviateService),
      );
    },

    /**
     * The metadata and object routes address a collection by name, and the
     * registry is the only place that says which tenant a name belongs to — so
     * this is a lookup, not a guess.
     */
    async collectionVisible(tenantId, collectionName) {
      if (!tenantId) return false;
      const rows = await weaviateService.getTenantCollections(tenantId);
      return rows.some((row) => (row.weaviate_collection_name || row.name) === collectionName);
    },
  };
}
