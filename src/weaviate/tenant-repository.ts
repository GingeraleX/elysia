import type { WeaviateClient } from "weaviate-ts-client";
import type { CollectionRow, TenantRow, UserTenantRoleRow } from "./service";

/**
 * The narrow surface a repository needs from the service: the client and one
 * retry policy. Keeping it this small is what lets a test hand in a fake.
 */
export interface WeaviateQueryPort {
  client: WeaviateClient;
  retry<T>(fn: () => Promise<T>): Promise<T>;
}

/** Tenants, roles and membership: who exists, and which tenant they belong to. */
export class TenantRepository {
  constructor(private readonly port: WeaviateQueryPort) {}

  async createTenant(id: string, name: string, ownerUserId: string): Promise<void> {
    await this.port.client.data
      .creator()
      .withClassName("Tenant")
      .withProperties({
        uuid: id,
        name,
        owner_user_id: ownerUserId,
        created_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Create a role for a tenant
   */

  async createRole(
    id: string,
    tenantId: string,
    name: string,
    permissions: string[]
  ): Promise<void> {
    await this.port.client.data
      .creator()
      .withClassName("Role")
      .withProperties({
        uuid: id,
        tenant_id: tenantId,
        name,
        permissions: permissions,  // Pass array directly, not stringified
        created_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Assign user to tenant with role
   */

  async assignUserToTenant(
    userId: string,
    tenantId: string,
    roleId: string
  ): Promise<void> {
    const uuid = `${userId}-${tenantId}`;
    await this.port.client.data
      .creator()
      .withClassName("UserTenantRole")
      .withProperties({
        uuid,
        user_id: userId,
        tenant_id: tenantId,
        role_id: roleId,
        assigned_at: new Date().toISOString(),
      })
      .do();
  }

  /**
   * Look up the registry row for a data class inside one tenant.
   * Returns the oldest row when history left duplicates behind, or null.
   */

  async getTenant(tenantId: string): Promise<TenantRow | undefined> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Tenant")
        .withWhere({
          path: ["uuid"],
          operator: "Equal",
          valueString: tenantId,
        })
        .withFields("uuid name owner_user_id created_at")
        .do();

      return result.data?.Get?.Tenant?.[0] as TenantRow | undefined;
    });
  }

  /**
   * Get user's tenants (via UserTenantRole)
   */

  async getUserTenants(userId: string): Promise<UserTenantRoleRow[]> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("UserTenantRole")
        .withWhere({
          path: ["user_id"],
          operator: "Equal",
          valueString: userId,
        })
        .withFields("uuid user_id tenant_id role_id assigned_at")
        .do();

      return (result.data?.Get?.UserTenantRole || []) as UserTenantRoleRow[];
    });
  }

  /**
   * Resolve the tenant whose collections guest mode shows.
   *
   * `GUEST_TENANT_ID` wins when set; otherwise the tenant owning the most
   * registered collections is used, falling back to the first tenant. This lets
   * the demo corpus be picked automatically without touching the frontend.
   */

  async getShowcaseTenantId(): Promise<string | null> {
    const configured = process.env.GUEST_TENANT_ID?.trim();
    if (configured) return configured;

    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Collection")
        .withFields("tenant_id")
        .withLimit(10_000)
        .do();

      const counts = new Map<string, number>();
      for (const row of (result.data?.Get?.Collection || []) as CollectionRow[]) {
        const tenantId = row.tenant_id;
        if (!tenantId) continue;
        counts.set(tenantId, (counts.get(tenantId) ?? 0) + 1);
      }

      let best: string | null = null;
      let bestCount = 0;
      for (const [tenantId, count] of counts) {
        if (count > bestCount) {
          best = tenantId;
          bestCount = count;
        }
      }
      if (best) return best;

      const tenants = await this.port.client.graphql
        .get()
        .withClassName("Tenant")
        .withFields("uuid")
        .withLimit(1)
        .do();
      return (tenants.data?.Get?.Tenant?.[0]?.uuid as string) ?? null;
    });
  }

  /**
   * Resolve the tenant a request should read and write under.
   *
   * Members get their own tenant. A guest has only a device fingerprint, which
   * is in no UserTenantRole, so it falls back to the showcase tenant — the same
   * tenant whose collections guest mode browses. Guest writes stay scoped to
   * that tenant and keyed by the fingerprint, so one visitor never sees another
   * visitor's conversations.
   */

  async resolveTenantForUser(userId: string): Promise<string | null> {
    const tenants = await this.getUserTenants(userId);
    if (tenants && tenants.length > 0) return tenants[0].tenant_id;
    return this.getShowcaseTenantId();
  }

  /**
   * Get collections for tenant
   */
}
