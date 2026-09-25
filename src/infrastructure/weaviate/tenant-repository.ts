import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { Filters } from "weaviate-client";
import { asIsoString, asString } from "./graphql-result";
import type { RoleRow, TenantRow, UserTenantRoleRow } from "./service";
import { logWarn } from "../../shared/pipeline-logger";

/**
 * The narrow surface a repository needs from the service: the client and one
 * retry policy. Keeping it this small is what lets a test hand in a fake.
 */
export interface WeaviateQueryPort {
  v3(): Promise<V3Client>;
  retry<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Rows come back as an open record rather than as a per-class interface: the
 * client's `Properties` constraint needs a string index signature, which erases
 * the very field types an interface would add. Fields are read through the same
 * coercions the GraphQL path uses, so a renamed or retyped property surfaces as
 * `undefined` instead of as a silently wrong value.
 */
type Row = Record<string, WeaviateField>;

function toTenantRow(row: Row): TenantRow {
  return {
    uuid: asString(row, "uuid"),
    name: asString(row, "name"),
    owner_user_id: asString(row, "owner_user_id"),
    created_at: asIsoString(row, "created_at"),
  };
}

function toUserTenantRoleRow(row: Row): UserTenantRoleRow {
  return {
    uuid: asString(row, "uuid"),
    user_id: asString(row, "user_id"),
    // tenant_id is what fences every scoped read downstream, so it is the one
    // field normalised to a string: an absent tenant becomes "" (matches
    // nothing) rather than leaking the previous tenant's scope.
    tenant_id: asString(row, "tenant_id") ?? "",
    role_id: asString(row, "role_id"),
    assigned_at: asIsoString(row, "assigned_at"),
  };
}

function toRoleRow(row: Row): RoleRow {
  return {
    uuid: asString(row, "uuid"),
    tenant_id: asString(row, "tenant_id"),
    name: asString(row, "name"),
    created_at: asIsoString(row, "created_at"),
  };
}

/**
 * Tenants, roles and membership: who exists, and which tenant they belong to.
 *
 * Reads and writes go through the v3 collection API, so this class no longer
 * builds GraphQL strings or `withProperties` chains. The tenant fence is
 * unchanged: every lookup is still an exact match on the identity it is given
 * (`Tenant.uuid`, `UserTenantRole.user_id`), and getUserTenants remains the
 * single source of the `tenant_id` that scopes everything else.
 */
export class TenantRepository {
  /** The missing-configuration warning is one fact about the deployment, so it is said once. */
  private showcaseWarned = false;

  constructor(private readonly port: WeaviateQueryPort) {}

  async createTenant(id: string, name: string, ownerUserId: string): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("Tenant");
    await collection.data.insert({
      properties: {
        uuid: id,
        name,
        owner_user_id: ownerUserId,
        created_at: new Date().toISOString(),
      },
    });
  }

  /**
   * Create a role for a tenant
   */

  async createRole(
    id: string,
    tenantId: string,
    name: string,
    permissions: string[],
  ): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("Role");
    await collection.data.insert({
      properties: {
        uuid: id,
        tenant_id: tenantId,
        name,
        permissions,
        created_at: new Date().toISOString(),
      },
    });
  }

  /**
   * Look up a role by its registry id, so a caller can create it only when it
   * is absent — the shared per-tenant USER role is created by the first invite
   * registration and reused by every later one.
   */
  async getRole(id: string): Promise<RoleRow | undefined> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Role");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(id),
        limit: 1,
      });
      const first = objects[0];
      return first ? toRoleRow(first.properties) : undefined;
    });
  }

  /**
   * Assign user to tenant with role
   */

  async assignUserToTenant(userId: string, tenantId: string, roleId: string): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("UserTenantRole");
    await collection.data.insert({
      properties: {
        uuid: `${userId}-${tenantId}`,
        user_id: userId,
        tenant_id: tenantId,
        role_id: roleId,
        assigned_at: new Date().toISOString(),
      },
    });
  }

  /**
   * Drop a member's membership of one tenant. Filtered on both identities, so
   * removing a member of one tenant can never touch their row in another.
   */
  async removeUserFromTenant(userId: string, tenantId: string): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("UserTenantRole");
    await collection.data.deleteMany(
      Filters.and(
        collection.filter.byProperty("user_id").equal(userId),
        collection.filter.byProperty("tenant_id").equal(tenantId),
      ),
    );
  }

  /**
   * Look up the registry row for a data class inside one tenant.
   * Returns the oldest row when history left duplicates behind, or null.
   */

  async getTenant(tenantId: string): Promise<TenantRow | undefined> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Tenant");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(tenantId),
        limit: 1,
      });
      const first = objects[0];
      return first ? toTenantRow(first.properties) : undefined;
    });
  }

  /**
   * Get user's tenants (via UserTenantRole)
   */

  async getUserTenants(userId: string): Promise<UserTenantRoleRow[]> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("UserTenantRole");
      // No explicit limit, same as the GraphQL query this replaces: the server's
      // default page size applies.
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("user_id").equal(userId),
      });
      return objects.map((object) => toUserTenantRoleRow(object.properties));
    });
  }

  /**
   * Resolve the tenant whose collections guest mode shows.
   *
   * `GUEST_TENANT_ID` is the only source. It used to fall back to guessing —
   * the tenant with the most registered collections, then whichever tenant came
   * back first — and a guess is not a safe answer for the scope that fences
   * every guest read: on a host with a one-collection demo next to a
   * one-collection company the count tied, and guest mode showed the company's
   * private corpus whenever the cluster happened to return it first. Unset now
   * means an empty guest showcase plus one warning that names the knob.
   */

  async getShowcaseTenantId(): Promise<string | null> {
    const configured = process.env.GUEST_TENANT_ID?.trim();
    if (configured) return configured;

    if (!this.showcaseWarned) {
      this.showcaseWarned = true;
      logWarn(
        "[Tenancy] GUEST_TENANT_ID is not set, so guest mode has no showcase corpus and " +
          "serves an empty one. Set it to the tenant that holds the demo data; this resolver " +
          "will not guess a tenant, because guessing can pick somebody's private corpus.",
      );
    }
    return null;
  }

  /**
   * Resolve the tenant a request should read and write under.
   *
   * Members get their own tenant. A guest has only a device fingerprint, which
   * is in no UserTenantRole, so it falls back to the showcase tenant — the same
   * tenant whose collections guest mode browses. Guest writes stay scoped to
   * that tenant and keyed by the fingerprint, so one visitor never sees another
   * visitor's conversations. With no showcase configured the scope is `null`,
   * which every scoped read answers as empty rather than as somebody else's.
   */

  async resolveTenantForUser(userId: string): Promise<string | null> {
    const tenants = await this.getUserTenants(userId);
    const [ownTenant] = tenants ?? [];
    if (ownTenant) return ownTenant.tenant_id;
    return this.getShowcaseTenantId();
  }

  /**
   * Get collections for tenant
   */
}
