import { describe, expect, it } from "bun:test";
import type { ErpConnection, ErpSettings } from "@enviria/contracts";
import { createBase } from "../../src/app/base";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { ScopeDeps } from "../../src/application/tenancy/caller-scope";
import { createErpRoutes } from "../../src/presentation/routes/erp";
import {
  ErpSettingsService,
  type ErpConfigPort,
} from "../../src/application/erp/erp-settings-service";
import { maskErpSecrets } from "../../src/domain/config/secret-fields";

function connection(patch: Partial<ErpConnection> = {}): ErpConnection {
  return {
    id: "odoo",
    name: "Silkode",
    provider: "odoo",
    enabled: true,
    endpoint: "http://odoo:8069",
    database: "silkode",
    host: "erp.example.test",
    companyIds: [1],
    limit: 25,
    models: ["sale.order", "x_silkode.job"],
    credentials: [{ id: "sales", name: "Sales", apiKey: crypto.randomUUID(), userIds: ["user-a"] }],
    ...patch,
  };
}
function settings(patch: Partial<ErpConnection> = {}): ErpSettings {
  return { connections: [connection(patch)], defaultConnectionId: "odoo" };
}

function harness(
  options: {
    role?: string;
    tenantId?: string | null;
    empty?: boolean;
    noDefault?: boolean;
    foreign?: boolean;
    fail?: boolean;
    identityFailure?: boolean;
  } = {},
) {
  const tenantId = options.tenantId === undefined ? "tenant-a" : options.tenantId;
  const secret = settings();
  const backend = defaultBackendConfig("existing-default");
  backend.settings.ERP = secret;
  const saved: Parameters<ErpConfigPort["saveTenantConfig"]>[0][] = [];
  const reads: string[][] = [];
  let exists = !options.empty;
  const port: ErpConfigPort = {
    getTenantConfigs: async (tenant) => {
      reads.push([tenant]);
      if (options.fail) throw new Error(JSON.stringify(secret));
      return exists
        ? [
            {
              uuid: "existing-default",
              tenant_id: options.foreign ? "tenant-b" : "tenant-a",
              is_default: !options.noDefault,
            },
          ]
        : [];
    },
    getTenantConfigFor: async (tenant, id) => {
      reads.push([tenant, id]);
      return options.foreign || tenant !== "tenant-a"
        ? null
        : { backend, frontend: defaultFrontendConfig() };
    },
    saveTenantConfig: async (value) => {
      saved.push(value);
      backend.settings = { ...backend.settings, ...value.settings };
      exists = true;
      return {};
    },
  };
  const scope: ScopeDeps = {
    verify: async (token) =>
      token === "valid" ? { userId: "owner", email: "owner@example.test", role: "OWNER" } : null,
    findUser: async () => ({
      id: "owner",
      role: options.role ?? "OWNER",
      status: "APPROVED",
      tenantId,
    }),
    resolveTenantForUser: async () => tenantId,
    showcaseTenantId: async () => "showcase",
  };
  const app = createBase(crypto.randomUUID(), true);
  const probes: Array<{ connection: ErpConnection; key: string }> = [];
  createErpRoutes(app, {
    config: port,
    scope,
    createReader: (connection, key) => {
      probes.push({ connection, key });
      return {
        describe: async () => ({}),
        read: async () => ({ records: [] }),
        identity: async () => {
          if (options.identityFailure) throw new Error(`Remote traceback ${key}`);
          return { userId: 7, companyIds: [1] };
        },
      };
    },
  });
  const request = (
    method = "GET",
    body?: unknown,
    authorization: string | null = "Bearer valid",
    query = "",
  ) =>
    app.handle(
      new Request(`http://local/settings/owner/erp${query}`, {
        method,
        headers: {
          ...(authorization ? { authorization } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { request, saved, reads, probes, backend, secret, service: new ErpSettingsService(port) };
}

describe("owner ERP settings", () => {
  it("tests a disabled draft with the exact stored mask without saving or assigning users", async () => {
    const h = harness();
    const draft = maskErpSecrets(h.secret).connections[0];
    if (!draft) throw new Error("missing connection");
    draft.enabled = false;
    const response = await h.request(
      "POST",
      { connection: draft, credentialId: "sales" },
      "Bearer valid",
      "/test",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, userId: 7, companyIds: [1] });
    expect(h.probes[0]?.key).toBe(h.secret.connections[0]?.credentials[0]?.apiKey);
    expect(h.probes[0]?.connection.enabled).toBe(true);
    expect(h.saved).toEqual([]);
  });

  it("does not restore a test key for a changed destination, credential or foreign tenant", async () => {
    for (const patch of [
      { endpoint: "http://other-odoo:8069" },
      { database: "other" },
      { host: "other.example.test" },
      { id: "other" },
    ]) {
      const h = harness();
      const draft = maskErpSecrets(h.secret).connections[0];
      const response = await h.request(
        "POST",
        { connection: { ...draft, ...patch }, credentialId: "sales" },
        "Bearer valid",
        "/test",
      );
      expect(response.status).toBe(400);
      expect(h.probes).toEqual([]);
      expect(h.saved).toEqual([]);
    }
    const h = harness({ foreign: true });
    expect(
      (
        await h.request(
          "POST",
          { connection: connection(), credentialId: "sales" },
          "Bearer valid",
          "/test",
        )
      ).status,
    ).toBe(404);
    expect(h.probes).toEqual([]);
  });

  it("refuses test calls from non-owners and without authentication", async () => {
    const h = harness({ role: "ADMIN" });
    const body = { connection: connection(), credentialId: "sales" };
    expect((await h.request("POST", body, "Bearer valid", "/test")).status).toBe(403);
    expect((await h.request("POST", body, null, "/test")).status).toBe(401);
    expect(h.reads).toEqual([]);
    expect(h.probes).toEqual([]);
  });

  it("sanitizes test failures and rejects unknown credentials and invalid company scope", async () => {
    const h = harness({ identityFailure: true });
    const response = await h.request(
      "POST",
      { connection: connection(), credentialId: "sales" },
      "Bearer valid",
      "/test",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: false,
      error:
        "ERP connection test failed. Check the endpoint, database, API key and company access.",
    });
    expect(h.saved).toEqual([]);
    const normal = harness();
    expect(
      (
        await normal.request(
          "POST",
          { connection: connection(), credentialId: "unknown" },
          "Bearer valid",
          "/test",
        )
      ).status,
    ).toBe(400);
    expect((await normal.request("PATCH", { erp: settings({ companyIds: [] }) })).status).toBe(400);
    expect(normal.probes).toEqual([]);
  });
  it("reads only the scoped default and masks credentials", async () => {
    const h = harness();
    const response = await h.request("GET", undefined, "Bearer valid", "?tenant_id=tenant-b");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ erp: maskErpSecrets(h.secret) });
    expect(h.reads).toContainEqual(["tenant-a", "existing-default"]);
    expect(h.reads.flat()).not.toContain("tenant-b");
  });
  it("saves into the existing default without replacing unrelated settings", async () => {
    const h = harness();
    const next = maskErpSecrets(h.secret);
    const response = await h.request("PATCH", { erp: next });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ erp: next });
    expect(h.saved[0]).toMatchObject({
      id: "existing-default",
      tenant_id: "tenant-a",
      is_default: true,
      settings: { ERP: h.secret },
    });
    expect(h.saved[0]?.backend).toBeUndefined();
  });
  it("creates the normal default config when none exists", async () => {
    const h = harness({ empty: true });
    expect(await (await h.request()).json()).toEqual({
      erp: { connections: [], defaultConnectionId: "" },
    });
    expect(h.saved).toHaveLength(0);
    expect((await h.request("PATCH", { erp: settings() })).status).toBe(200);
    expect(h.saved[0]).toMatchObject({ tenant_id: "tenant-a", is_default: true });
  });
  it("creates a default without promoting or copying an unrelated nondefault config", async () => {
    const h = harness({ noDefault: true });
    expect(await (await h.request()).json()).toEqual({
      erp: { connections: [], defaultConnectionId: "" },
    });
    expect((await h.request("PATCH", { erp: settings() })).status).toBe(200);
    expect(h.saved[0]?.id).not.toBe("existing-default");
    expect(h.saved[0]?.is_default).toBe(true);
  });
  for (const role of ["ADMIN", "MEMBER", "VIEWER", "GUEST"]) {
    it(`denies ${role} even when the token claims OWNER`, async () => {
      const h = harness({ role });
      expect((await h.request()).status).toBe(403);
      expect((await h.request("PATCH", { erp: settings() })).status).toBe(403);
      expect(h.reads).toEqual([]);
      expect(h.saved).toEqual([]);
    });
  }
  it("requires authentication and a resolved tenant", async () => {
    const h = harness();
    expect((await h.request("GET", undefined, null)).status).toBe(401);
    expect((await h.request("GET", undefined, "Bearer invalid")).status).toBe(401);
    const noTenant = harness({ tenantId: null });
    expect((await noTenant.request()).status).toBe(403);
    expect(noTenant.reads).toEqual([]);
  });
  it("does not overwrite a foreign or disappeared default", async () => {
    const h = harness({ foreign: true });
    expect((await h.request()).status).toBe(404);
    expect((await h.request("PATCH", { erp: settings() })).status).toBe(404);
    expect(h.saved).toEqual([]);
  });
  it("sanitizes infrastructure and schema errors", async () => {
    const h = harness({ fail: true });
    const response = await h.request();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("apiKey");
    const normal = harness();
    const malformed = await normal.request("PATCH", {
      erp: {
        connections: [{ ...connection(), limit: "private-value" }],
        defaultConnectionId: "odoo",
      },
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain("private-value");
  });

  for (const endpoint of [
    "ftp://odoo",
    "http://user:password@odoo",
    "http://odoo/path",
    "http://odoo/?x=1",
    "http://odoo/#fragment",
    "http://169.254.169.254",
    "http://0xa9fea9fe",
    "http://2852039166",
    "http://%31%36%39.254.169.254",
    "http://[fe80::1]",
    "http://[::ffff:169.254.169.254]",
    "http://metadata.google.internal",
    "http://metadata.google.internal.",
    "http://100.100.100.200",
    "http://odoo/../",
    "http://odoo/%2e",
    "http://odoo/?",
    "http://odoo/#",
    " http://odoo",
    "http://metadata.azure.internal",
    "http://instance-data",
    "http://odoo:0",
    "http://a..b",
    "http://[64:ff9b::a9fe:a9fe]",
    "http://[2002:a9fe:a9fe::1]",
    "http://internal.metadata.google.internal",
  ]) {
    it(`rejects unsafe endpoint ${endpoint}`, async () => {
      const h = harness();
      expect((await h.request("PATCH", { erp: settings({ endpoint }) })).status).toBe(400);
      expect(h.saved).toEqual([]);
    });
  }
  for (const patch of [
    { endpoint: "" },
    { database: "" },
    { models: [] },
    { credentials: [] },
    { credentials: [{ id: "c", name: "c", apiKey: "", userIds: [] }] },
    { credentials: [{ id: "c", name: "c", apiKey: "key with spaces", userIds: [] }] },
    { models: ["ir.config_parameter"] },
    { models: ["res.users.apikeys"] },
    { models: ["res.config.settings"] },
    { models: ["res.usersprivate"] },
    { models: ["res.configuration"] },
    { models: ["ai.service"] },
    { host: "metadata.google.internal" },
    {
      credentials: [
        { id: "a", name: "a", apiKey: "test", userIds: ["u"] },
        { id: "b", name: "b", apiKey: "test", userIds: ["u"] },
      ],
    },
    {
      credentials: [
        { id: "a", name: "a", apiKey: "test", userIds: [] },
        { id: "a", name: "a", apiKey: "test", userIds: [] },
      ],
    },
  ]) {
    it(`rejects invalid business configuration ${JSON.stringify(patch)}`, async () => {
      const h = harness();
      expect((await h.request("PATCH", { erp: settings(patch) })).status).toBe(400);
      expect(h.saved).toEqual([]);
    });
  }
  it("rejects duplicate connections and dangling defaults in the service too", async () => {
    const h = harness();
    const next = settings();
    next.connections.push(connection());
    await expect(h.service.save("tenant-a", "owner", next)).rejects.toThrow();
    await expect(
      h.service.save("tenant-a", "owner", { ...settings(), defaultConnectionId: "missing" }),
    ).rejects.toThrow();
  });
  it("requires retyping a masked key after any destination change even while disabled", async () => {
    const h = harness();
    const next = maskErpSecrets(h.secret);
    const c = next.connections[0];
    if (!c) throw new Error("missing connection");
    c.endpoint = "http://other-odoo:8069";
    c.enabled = false;
    expect((await h.request("PATCH", { erp: next })).status).toBe(400);
    expect(h.saved).toEqual([]);
    const credential = c.credentials[0];
    if (!credential) throw new Error("missing credential");
    credential.apiKey = crypto.randomUUID();
    expect((await h.request("PATCH", { erp: next })).status).toBe(200);
  });
  it("allows disabled drafts and private Docker endpoints, without implicit mappings", async () => {
    const h = harness();
    expect(
      (
        await h.request("PATCH", {
          erp: settings({
            enabled: false,
            endpoint: "",
            database: "",
            credentials: [],
            models: [],
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (await h.request("PATCH", { erp: settings({ endpoint: "http://192.168.1.4:8069" }) })).status,
    ).toBe(200);
  });
});

describe("owner ERP targeting (?user_id=)", () => {
  function targetingHarness(role = "OWNER") {
    const tenantByUser: Record<string, string> = { owner: "tenant-a", "user-b": "tenant-b" };
    const reads: string[][] = [];
    const saved: Parameters<ErpConfigPort["saveTenantConfig"]>[0][] = [];
    const backend = defaultBackendConfig("cfg");
    backend.settings.ERP = settings();
    const port: ErpConfigPort = {
      getTenantConfigs: async (tenant) => {
        reads.push([tenant]);
        return [{ uuid: "cfg", tenant_id: tenant, is_default: true }];
      },
      getTenantConfigFor: async (tenant, id) => {
        reads.push([tenant, id]);
        return { backend, frontend: defaultFrontendConfig() };
      },
      saveTenantConfig: async (value) => {
        saved.push(value);
        return {};
      },
    };
    const scope: ScopeDeps = {
      verify: async (token) =>
        token === "valid" ? { userId: "owner", email: "owner@example.test", role: "OWNER" } : null,
      findUser: async () => ({ id: "owner", role, status: "APPROVED", tenantId: "tenant-a" }),
      resolveTenantForUser: async (id) => tenantByUser[id] ?? null,
      showcaseTenantId: async () => "showcase",
    };
    const app = createBase(crypto.randomUUID(), true);
    createErpRoutes(app, { config: port, scope });
    const request = (
      method = "GET",
      body?: unknown,
      authorization: string | null = "Bearer valid",
      query = "",
    ) =>
      app.handle(
        new Request(`http://local/settings/owner/erp${query}`, {
          method,
          headers: {
            ...(authorization ? { authorization } : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    return { request, reads, saved };
  }

  it("reads the named account's tenant, not the owner's own", async () => {
    const h = targetingHarness();
    const res = await h.request("GET", undefined, "Bearer valid", "?user_id=user-b");
    expect(res.status).toBe(200);
    expect(h.reads.flat()).toContain("tenant-b");
    expect(h.reads.flat()).not.toContain("tenant-a");
  });

  it("saves into the named account's tenant", async () => {
    const h = targetingHarness();
    const res = await h.request("PATCH", { erp: settings() }, "Bearer valid", "?user_id=user-b");
    expect(res.status).toBe(200);
    expect(h.saved[0]?.tenant_id).toBe("tenant-b");
  });

  it("tests a connection against the named account's tenant", async () => {
    const h = targetingHarness();
    const res = await h.request(
      "POST",
      { connection: connection(), credentialId: "sales" },
      "Bearer valid",
      "/test?user_id=user-b",
    );
    expect(res.status).toBe(200);
    expect(h.reads.flat()).toContain("tenant-b");
    expect(h.reads.flat()).not.toContain("tenant-a");
  });

  it("keeps the owner's own tenant when no account is named", async () => {
    const h = targetingHarness();
    expect((await h.request()).status).toBe(200);
    expect(h.reads.flat()).toContain("tenant-a");
    expect(h.reads.flat()).not.toContain("tenant-b");
  });

  it("🔒 refuses a non-owner naming another account", async () => {
    const h = targetingHarness("ADMIN");
    const res = await h.request("GET", undefined, "Bearer valid", "?user_id=user-b");
    expect(res.status).toBe(403);
    expect(h.reads).toEqual([]);
    expect(h.saved).toEqual([]);
  });
});
