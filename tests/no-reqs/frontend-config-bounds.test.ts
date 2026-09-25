/**
 * The saved traversal budget is bounded, in milliseconds, by the route itself.
 *
 * `tree_timeout` was seeded `10` while the walk that reads it counts
 * milliseconds, so the value a reader saw as ten seconds cut every search after
 * ten milliseconds. The unit is now milliseconds on both ends, and the floor
 * makes a seconds-scale value unsaveable rather than silently reinterpreted.
 *
 * Asserted through the mounted route, not against a re-declared schema: what
 * matters is the body the endpoint accepts and what reaches the store.
 */
import { describe, expect, it } from "bun:test";
import { TIMEOUT_BOUNDS } from "@enviria/contracts";
import { createBase } from "../../src/app/base";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { ScopeDeps } from "../../src/application/tenancy/caller-scope";
import type { ConfigPort, TenantPort } from "../../src/presentation/routes/route-deps";
import { createUserConfigWriteRoutes } from "../../src/presentation/routes/user-config/write";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";

function harness() {
  const saved: Parameters<ConfigPort["saveTenantConfig"]>[0][] = [];
  const port: ConfigPort & TenantPort = {
    createTenant: async () => {
      throw new Error("unexpected provisioning");
    },
    createRole: async () => {
      throw new Error("unexpected provisioning");
    },
    assignUserToTenant: async () => {
      throw new Error("unexpected provisioning");
    },
    getRole: async () => undefined,
    removeUserFromTenant: async () => {
      throw new Error("unexpected provisioning");
    },
    getTenant: async () => undefined,
    getTenantCollections: async () => [],
    getUserTenants: async () => [{ tenant_id: "tenant-a" }],
    resolveTenantForUser: async () => "tenant-a",
    getShowcaseTenantId: async () => "showcase",
    getTenantConfigs: async () => [{ uuid: "default", is_default: true }],
    getTenantConfigFor: async () => ({
      backend: defaultBackendConfig("default"),
      frontend: defaultFrontendConfig(),
    }),
    getTenantConfig: async () => ({
      backend: defaultBackendConfig("default"),
      frontend: defaultFrontendConfig(),
    }),
    saveTenantConfig: async (value) => {
      saved.push(value);
      return {};
    },
    clearDefaultConfigs: async () => {},
    deleteTenantConfig: async () => {},
  };
  const scope: ScopeDeps = {
    verify: async () => ({ userId: "user-a", email: "user@example.test", role: "OWNER" }),
    findUser: async () => ({
      id: "user-a",
      role: "OWNER",
      status: "APPROVED",
      tenantId: "tenant-a",
    }),
    resolveTenantForUser: async () => "tenant-a",
    showcaseTenantId: async () => "showcase",
  };
  const app = createBase(crypto.randomUUID(), true);
  createUserConfigWriteRoutes(app, port, new RuntimeState(), scope);
  const patch = (body: unknown) =>
    app.handle(
      new Request("http://local/user/config/frontend_config/user-a", {
        method: "PATCH",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { patch, saved };
}

describe("PATCH /user/config/frontend_config — the timeout bounds", () => {
  it("saves the millisecond budgets the defaults seed", async () => {
    const h = harness();
    const response = await h.patch({ tree_timeout: 300_000, client_timeout: 30_000 });
    expect(response.status).toBe(200);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]?.frontend).toEqual({ tree_timeout: 300_000, client_timeout: 30_000 });
  });

  it("saves one field alone — every key is optional", async () => {
    const h = harness();
    expect((await h.patch({ client_timeout: 45_000 })).status).toBe(200);
    expect(h.saved[0]?.frontend).toEqual({ client_timeout: 45_000 });
    expect((await h.patch({})).status).toBe(200);
  });

  it("refuses the seconds-scale values the field used to carry", async () => {
    for (const body of [{ tree_timeout: 10 }, { client_timeout: 3 }, { tree_timeout: 0 }]) {
      const h = harness();
      const response = await h.patch(body);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(h.saved).toEqual([]);
    }
  });

  it("refuses a budget past the ceiling", async () => {
    for (const key of ["tree_timeout", "client_timeout"] as const) {
      const h = harness();
      const response = await h.patch({ [key]: TIMEOUT_BOUNDS[key].maximum + 1 });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(h.saved).toEqual([]);
    }
  });

  it("refuses a budget that is not a number", async () => {
    const h = harness();
    const response = await h.patch({ tree_timeout: "300000" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(h.saved).toEqual([]);
  });

  it("accepts both ends of the declared range", async () => {
    for (const key of ["tree_timeout", "client_timeout"] as const) {
      for (const value of [TIMEOUT_BOUNDS[key].minimum, TIMEOUT_BOUNDS[key].maximum]) {
        const h = harness();
        expect((await h.patch({ [key]: value })).status).toBe(200);
        expect(h.saved[0]?.frontend).toEqual({ [key]: value });
      }
    }
  });
});
