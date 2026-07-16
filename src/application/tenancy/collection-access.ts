import { isTenantAdmin, type CallerScope } from "./caller-scope";
import type { CollectionAccessRow } from "../../infrastructure/persistence/repositories/collection-access-repository";

/** A collection row as the registry reports it, before a canonical name is chosen. */
export interface NamedCollection {
  name?: string | null;
  weaviate_collection_name?: string | null;
}

/**
 * The canonical registry name a collection is addressed by everywhere — the
 * access matrix, the read-time filter and the grant target must all agree on it,
 * so the derivation lives here once rather than in each route.
 */
export function canonicalCollectionName(col: NamedCollection): string {
  return col.weaviate_collection_name || col.name || "";
}

/**
 * Collection access decisions, kept out of the routes so the Data listing, the
 * chat source picker and the object reads all answer "may this caller read this
 * collection" the same way.
 *
 * The rule is the one the schema states: a collection with no grants is open to
 * every member of its tenant; the first grant restricts it to exactly the listed
 * users. Admins and owners bypass the grant — administering the tenant is what
 * those roles are for. Guests land in the showcase tenant, which carries no
 * grants, so their reading is unchanged.
 */

/** Index a tenant's grants by collection name → the set of allowed user ids. */
export function indexCollectionAccess(
  rows: readonly CollectionAccessRow[],
): Map<string, Set<string>> {
  const byCollection = new Map<string, Set<string>>();
  for (const row of rows) {
    let allowed = byCollection.get(row.collectionName);
    if (!allowed) {
      allowed = new Set();
      byCollection.set(row.collectionName, allowed);
    }
    allowed.add(row.userId);
  }
  return byCollection;
}

/** Whether this caller may read a collection, given the tenant's indexed grants. */
export function canAccessCollection(
  scope: CallerScope,
  collectionName: string,
  byCollection: Map<string, Set<string>>,
): boolean {
  if (isTenantAdmin(scope)) return true;
  const allowed = byCollection.get(collectionName);
  // No grants recorded → the collection is open to the whole tenant.
  if (!allowed) return true;
  return allowed.has(scope.userId);
}
