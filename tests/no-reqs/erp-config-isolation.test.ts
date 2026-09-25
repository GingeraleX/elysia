import { describe, expect, it } from "bun:test";
import type { ErpSettings } from "@enviria/contracts";
import { createBase } from "../../src/app/base";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { ScopeDeps } from "../../src/application/tenancy/caller-scope";
import type { ConfigPort, TenantPort } from "../../src/presentation/routes/route-deps";
import { createUserConfigWriteRoutes } from "../../src/presentation/routes/user-config/write";
import { createUserConfigReadRoutes } from "../../src/presentation/routes/user-config/read";
import createTreeConfigRoutes, {
  createTreeConfigStore,
  peekTreeConfig,
} from "../../src/presentation/routes/tree-config";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { redactBackendConfig } from "../../src/presentation/routes/config-redaction";

function harness(role = "MEMBER") {
  const erp: ErpSettings = {
    defaultConnectionId: "odoo",
    connections: [
      {
        id: "odoo",
        name: "ERP",
        provider: "odoo",
        enabled: true,
        endpoint: "http://odoo:8069",
        database: "silkode",
        host: "",
        companyIds: [],
        limit: 25,
        models: ["sale.order"],
        credentials: [
          { id: "sales", name: "Sales", apiKey: crypto.randomUUID(), userIds: ["private-user-id"] },
        ],
      },
    ],
  };
  const backend = defaultBackendConfig("default");
  backend.settings.ERP = erp;
  const other = defaultBackendConfig("other");
  const saved: Parameters<ConfigPort["saveTenantConfig"]>[0][] = [];
  const deleted: string[] = [];
  const cleared: string[] = [];
  const document = (id: string) => (id === "default" ? backend : id === "other" ? other : null);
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
    getTenantConfigs: async () => [
      { uuid: "default", is_default: true },
      { uuid: "other", is_default: false },
    ],
    getTenantConfigFor: async (tenant, id) => {
      const found = document(id);
      return tenant === "tenant-a" && found
        ? { backend: found, frontend: defaultFrontendConfig() }
        : null;
    },
    getTenantConfig: async (id) => {
      const found = id === "foreign" ? backend : document(id);
      return found ? { backend: found, frontend: defaultFrontendConfig() } : null;
    },
    saveTenantConfig: async (value) => {
      saved.push(value);
      const found = document(value.id);
      if (found)
        found.settings = { ...found.settings, ...value.backend?.settings, ...value.settings };
      return {};
    },
    clearDefaultConfigs: async (_tenant, id) => {
      cleared.push(id);
    },
    deleteTenantConfig: async (id) => {
      deleted.push(id);
    },
  };
  const scope: ScopeDeps = {
    verify: async () => ({ userId: "user-a", email: "user@example.test", role }),
    findUser: async () => ({ id: "user-a", role, status: "APPROVED", tenantId: "tenant-a" }),
    resolveTenantForUser: async () => "tenant-a",
    showcaseTenantId: async () => "showcase",
  };
  const app = createBase(crypto.randomUUID(), true);
  const runtime = new RuntimeState();
  createUserConfigWriteRoutes(app, port, runtime, scope);
  createUserConfigReadRoutes(app, port, runtime, scope);
  const store = createTreeConfigStore();
  createTreeConfigRoutes(app, port, store);
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    app.handle(
      new Request(`http://local${path}`, {
        method,
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { request, erp, backend, saved, deleted, cleared, store };
}

describe("ERP cannot cross generic config boundaries", () => {
  it("removes the entire ERP object from generic redaction without mutating stored settings", () => {
    const h = harness();
    expect(redactBackendConfig(h.backend).settings.ERP).toBeUndefined();
    expect(h.backend.settings.ERP).toEqual(h.erp);
  });
  for (const role of ["OWNER", "MEMBER"]) {
    it(`rejects ${role} ERP writes and copies through generic config`, async () => {
      const h = harness(role);
      for (const id of ["default", "other", "new-copy"]) {
        const response = await h.request(`/user/config/user-a/${id}`, {
          config: { settings: { ERP: h.erp } },
        });
        expect(response.status).toBe(403);
      }
      expect(h.saved).toEqual([]);
      expect(h.cleared).toEqual([]);
    });
    it(`preserves ERP and default status when ${role} edits model settings`, async () => {
      const h = harness(role);
      const response = await h.request("/user/config/user-a/default", {
        config: { settings: { BASE_MODEL: "edited" } },
      });
      expect(response.status).toBe(200);
      expect(h.saved[0]?.is_default).toBe(true);
      expect(h.backend.settings.ERP).toEqual(h.erp);
      expect(await response.text()).not.toContain("private-user-id");
    });
  }
  it("refuses to demote, replace or delete the owner-managed ERP default", async () => {
    const h = harness();
    expect((await h.request("/user/config/user-a/default", { default: false })).status).toBe(403);
    expect((await h.request("/user/config/user-a/other", { default: true })).status).toBe(403);
    expect((await h.request("/user/config/user-a/default", undefined, "DELETE")).status).toBe(403);
    expect(h.deleted).toEqual([]);
    expect(h.saved).toEqual([]);
    expect(h.cleared).toEqual([]);
  });
  it("keeps default metadata when frontend-only preferences are changed", async () => {
    const h = harness();
    const response = await h.request(
      "/user/config/frontend_config/user-a",
      { tree_timeout: 120000 },
      "PATCH",
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: { error: "" },
    });
    expect(h.saved[0]?.is_default).toBe(true);
  });
  it("does not overwrite foreign tenant configs", async () => {
    const h = harness();
    expect(
      (
        await h.request("/user/config/user-a/foreign", {
          config: { settings: { BASE_MODEL: "changed" } },
        })
      ).status,
    ).toBe(404);
    expect(h.saved).toEqual([]);
  });
  for (const path of [
    "/user/config/user-a",
    "/user/config/user-a/default",
    "/tree/config/user-a/conversation",
  ]) {
    it(`never exposes ERP keys or user mappings on ${path}`, async () => {
      const h = harness();
      const response = await h.request(path);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("private-user-id");
      expect(text).not.toContain('"ERP"');
    });
  }
  it("rejects ERP injection into tree overrides", async () => {
    const h = harness();
    expect(
      (await h.request("/tree/config/user-a/conversation", { settings: { ERP: h.erp } })).status,
    ).toBe(403);
    expect(peekTreeConfig("user-a", "conversation", h.store)).toBeNull();
  });
  it("never copies ERP into a per-conversation override when loading a saved config", async () => {
    const h = harness();
    expect(
      (await h.request("/tree/config/user-a/conversation/default/load", {}, "POST")).status,
    ).toBe(200);
    expect(peekTreeConfig("user-a", "conversation", h.store)?.settings.ERP).toBeUndefined();
  });
});
