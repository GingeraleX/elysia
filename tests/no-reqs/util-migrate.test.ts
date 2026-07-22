/**
 * POST /util/migrate/:user_id — rebuild a tenant's collection classes.
 *
 * The endpoint exists because a tenant's data classes are created on demand
 * during ingestion, so a class can be missing, half-built, or left over from an
 * older shape. Upstream answered this by dropping and recreating the classes;
 * here the classes are SHARED between tenants — rows are separated by a
 * `tenant_id` property — so dropping one would take every other tenant's rows
 * with it. The route therefore rebuilds the SCHEMA of the tenant's own classes
 * and leaves the rows alone.
 *
 * What these cases pin:
 *   - only an ADMIN/OWNER of the named tenant may run it;
 *   - the tenant's own classes are rebuilt, and nobody else's;
 *   - running it twice changes nothing;
 *   - an in-flight ingestion refuses the run, and says why;
 *   - the run is audited: who, which tenant, what was rebuilt, how long.
 */
import { describe, expect, it } from "bun:test";
import { createBase } from "../../src/app/base";
import {
  createUtilMigrateRoutes,
  type MigrateDeps,
} from "../../src/presentation/routes/util/migrate";
import type {
  ClassRebuildOutcome,
  ClassRebuilder,
  MigrationAudit,
  MigrationAuditEntry,
} from "../../src/application/collections/tenant-migration";
import type { ScopeDeps, ScopeUserRow } from "../../src/application/tenancy/caller-scope";
import { DATA_CLASS_PROPERTIES } from "../../src/infrastructure/weaviate/data-class-schema";

const SECRET = "util-migrate-secret-at-least-32-chars";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

const ALL_PROPERTIES = DATA_CLASS_PROPERTIES.map((property) => property.name);

const USERS: Record<string, ScopeUserRow> = {
  "admin-a": { id: "admin-a", role: "ADMIN", status: "APPROVED", tenantId: TENANT_A },
  "member-a": { id: "member-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  "member-b": { id: "member-b", role: "MEMBER", status: "APPROVED", tenantId: TENANT_B },
  owner: { id: "owner", role: "OWNER", status: "APPROVED", tenantId: null },
};

function scopeDeps(): ScopeDeps {
  return {
    verify: async (token: string) => {
      const id = token.replace(/^token-/, "");
      const row = USERS[id];
      return row ? { userId: row.id, email: `${row.id}@example.test`, role: row.role } : null;
    },
    findUser: async (id: string) => USERS[id] ?? null,
    resolveTenantForUser: async (id: string) => USERS[id]?.tenantId ?? null,
    showcaseTenantId: async () => SHOWCASE,
  };
}

/** A rebuilder that behaves like the real one: stateful, and idempotent. */
function fakeRebuilder(existing: Record<string, string[]> = {}) {
  const classes = new Map<string, Set<string>>(
    Object.entries(existing).map(([name, properties]) => [name, new Set(properties)]),
  );
  const calls: string[] = [];
  const added: Array<{ class: string; property: string }> = [];

  const rebuilder: ClassRebuilder = {
    async rebuild(className: string): Promise<ClassRebuildOutcome> {
      calls.push(className);
      const known = classes.get(className);
      if (!known) {
        classes.set(className, new Set(ALL_PROPERTIES));
        return { className, status: "created", addedProperties: [] };
      }
      const missing = ALL_PROPERTIES.filter((property) => !known.has(property));
      for (const property of missing) {
        known.add(property);
        added.push({ class: className, property });
      }
      return {
        className,
        status: missing.length > 0 ? "properties-added" : "up-to-date",
        addedProperties: missing,
      };
    },
  };

  return { rebuilder, calls, added };
}

interface Harness {
  // The chained type the factory returns, not the base app's: Elysia's route
  // generic does not widen, so a chained instance is not assignable to the
  // base type (the TS2719 trap) — but it IS the type the handler lives on.
  app: ReturnType<typeof createUtilMigrateRoutes>;
  calls: string[];
  added: Array<{ class: string; property: string }>;
  audit: MigrationAuditEntry[];
  collectionsFor: string[];
}

function harness(options?: {
  existing?: Record<string, string[]>;
  ingesting?: boolean;
  collections?: Record<string, string[]>;
}): Harness {
  const { rebuilder, calls, added } = fakeRebuilder(options?.existing ?? {});
  const audit: MigrationAuditEntry[] = [];
  const collectionsFor: string[] = [];

  const auditPort: MigrationAudit = {
    async record(entry: MigrationAuditEntry) {
      audit.push(entry);
    },
  };

  const deps: MigrateDeps = {
    scope: scopeDeps(),
    collections: {
      async getTenantCollections(tenantId: string) {
        collectionsFor.push(tenantId);
        const names = options?.collections?.[tenantId] ?? [];
        return names.map((name) => ({ name, weaviate_collection_name: name }));
      },
    },
    rebuilder,
    ingestionActive: () => options?.ingesting === true,
    audit: auditPort,
  };

  return {
    app: createUtilMigrateRoutes(createBase(SECRET), deps),
    calls,
    added,
    audit,
    collectionsFor,
  };
}

const post = (app: Harness["app"], path: string, token?: string) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
  );

describe("POST /util/migrate/:user_id", () => {
  it("🔒 refuses a member who is not an administrator", async () => {
    const h = harness({ collections: { [TENANT_A]: ["Invoices"] } });
    const res = await post(h.app, "/util/migrate/member-a", "token-member-a");

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
    // The refusal happens before anything is read or rebuilt.
    expect(h.collectionsFor).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("🔒 refuses a guest", async () => {
    const h = harness({ collections: { [SHOWCASE]: ["Demos"] } });
    const res = await post(h.app, "/util/migrate/guest-fingerprint");

    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("unauthenticated");
    expect(h.calls).toEqual([]);
  });

  it("🔒 refuses an administrator who names another tenant's user", async () => {
    const h = harness({ collections: { [TENANT_B]: ["Secrets"] } });
    const res = await post(h.app, "/util/migrate/member-b", "token-admin-a");

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    expect(h.collectionsFor).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("rebuilds the tenant's own collections", async () => {
    const h = harness({ collections: { [TENANT_A]: ["Invoices", "Ledger"] } });
    const res = await post(h.app, "/util/migrate/admin-a", "token-admin-a");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      tenant_id: string;
      collections: Array<{ class: string; status: string }>;
      duration_ms: number;
    };
    expect(body.success).toBe(true);
    expect(body.tenant_id).toBe(TENANT_A);
    expect(body.collections.map((c) => c.class)).toEqual(["Invoices", "Ledger"]);
    expect(body.collections.every((c) => c.status === "created")).toBe(true);
    expect(typeof body.duration_ms).toBe("number");
    // The tenant's rows are the only ones the route looked at.
    expect(h.collectionsFor).toEqual([TENANT_A]);
    expect(h.calls).toEqual(["Invoices", "Ledger"]);
  });

  it("adds the properties a class is missing", async () => {
    const h = harness({
      existing: { Invoices: ["content", "tenant_id"] },
      collections: { [TENANT_A]: ["Invoices"] },
    });
    const res = await post(h.app, "/util/migrate/admin-a", "token-admin-a");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      collections: Array<{ class: string; status: string; added_properties: string[] }>;
    };
    expect(body.collections[0]?.status).toBe("properties-added");
    expect(body.collections[0]?.added_properties).toContain("chart_values");
    expect(h.added.map((a) => a.property)).toContain("chart_values");
  });

  it("running it twice changes nothing", async () => {
    const h = harness({ collections: { [TENANT_A]: ["Invoices"] } });

    const first = await post(h.app, "/util/migrate/admin-a", "token-admin-a");
    expect(first.status).toBe(200);
    expect(
      ((await first.json()) as { collections: Array<{ status: string }> }).collections[0]?.status,
    ).toBe("created");

    const second = await post(h.app, "/util/migrate/admin-a", "token-admin-a");
    expect(second.status).toBe(200);
    const body = (await second.json()) as {
      collections: Array<{ status: string; added_properties: string[] }>;
    };
    expect(body.collections[0]?.status).toBe("up-to-date");
    expect(body.collections[0]?.added_properties).toEqual([]);
    // Nothing was added on the second run — the rebuild is idempotent.
    expect(h.added).toEqual([]);
  });

  it("refuses while an ingestion is in flight, and says why", async () => {
    const h = harness({ ingesting: true, collections: { [TENANT_A]: ["Invoices"] } });
    const res = await post(h.app, "/util/migrate/admin-a", "token-admin-a");

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("conflict");
    expect(body.message.toLowerCase()).toContain("ingestion");
    expect(h.calls).toEqual([]);
  });

  it("audits who ran it, for which tenant, what was rebuilt and how long", async () => {
    const h = harness({ collections: { [TENANT_A]: ["Invoices"] } });
    const res = await post(h.app, "/util/migrate/admin-a", "token-admin-a");
    expect(res.status).toBe(200);

    expect(h.audit).toHaveLength(1);
    const entry = h.audit[0];
    expect(entry?.actorId).toBe("admin-a");
    expect(entry?.tenantId).toBe(TENANT_A);
    expect(entry?.action).toBe("tenant.migrate");
    expect(entry?.status).toBe("success");
    expect(typeof entry?.durationMs).toBe("number");
    expect(entry?.details?.collections).toEqual([
      { class: "Invoices", status: "created", added_properties: [] },
    ]);
  });

  it("lets an OWNER rebuild another tenant's classes", async () => {
    const h = harness({ collections: { [TENANT_B]: ["Secrets"] } });
    const res = await post(h.app, "/util/migrate/member-b", "token-owner");

    expect(res.status).toBe(200);
    expect(((await res.json()) as { tenant_id: string }).tenant_id).toBe(TENANT_B);
    expect(h.calls).toEqual(["Secrets"]);
  });

  it("does nothing for a tenant with no collections", async () => {
    const h = harness({ collections: {} });
    const res = await post(h.app, "/util/migrate/admin-a", "token-admin-a");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { collections: unknown[] };
    expect(body.collections).toEqual([]);
    expect(h.calls).toEqual([]);
  });
});
