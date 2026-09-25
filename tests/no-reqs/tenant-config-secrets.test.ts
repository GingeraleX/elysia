/**
 * Tenant secrets at rest — what the store writes and what it reads back.
 *
 * The store is the one place a tenant's settings reach Weaviate, so it is the
 * one place that has to encrypt them. These tests pin the three properties
 * that matter to a tenant:
 *
 *   - a saved provider key is not readable in the row;
 *   - a saved provider key comes back readable, so the backend can use it;
 *   - a row written before encryption existed still reads, and is rewritten
 *     encrypted the next time it is read.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { at } from "../support/narrow";
import {
  createTenantConfigRecorder,
  makeTenantConfigClient,
  type StoredRow,
  type TenantConfigFixture,
  type TenantConfigRecorder,
} from "../support/tenant-config-fake";
import type { ErpSettings } from "@enviria/contracts";
import { maskErpSecrets, maskSecret } from "../../src/domain/config/secret-fields";
import { encryptSecret, decryptSecret } from "../../src/infrastructure/crypto/secrets";

let rows: StoredRow[] = [];
let recorder: TenantConfigRecorder = createTenantConfigRecorder();

const fixture: TenantConfigFixture = {
  get rows() {
    return rows;
  },
  get recorder() {
    return recorder;
  },
};

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => makeTenantConfigClient(fixture),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

function service(): InstanceType<typeof WeaviateService> {
  return new WeaviateService("http://weaviate.test:8080");
}

const insertedSettings = (): Record<string, unknown> => {
  const raw = at(recorder.inserts, 0, "settings insert").settings_json;
  if (typeof raw !== "string") throw new Error("settings_json was not a string");
  return JSON.parse(raw) as Record<string, unknown>;
};

beforeEach(() => {
  rows = [];
  recorder = createTenantConfigRecorder();
});

function erpFixture(): ErpSettings {
  return {
    defaultConnectionId: "odoo",
    connections: [
      {
        id: "odoo",
        name: "Silkode",
        provider: "odoo",
        enabled: true,
        endpoint: "http://odoo:8069",
        database: "silkode",
        host: "",
        companyIds: [1],
        limit: 25,
        models: ["sale.order"],
        credentials: [
          { id: "sales", name: "Sales", apiKey: crypto.randomUUID(), userIds: ["user-a"] },
        ],
      },
    ],
  };
}

describe("nested ERP secrets in the existing tenant store", () => {
  it("round-trips encrypted ERP keys and keeps a same-destination mask", async () => {
    const erp = erpFixture();
    const store = service();
    await store.saveTenantConfig({ id: "cfg-erp", tenant_id: "t1", settings: { ERP: erp } });
    const first = at(recorder.inserts, 0, "ERP insert");
    const secret = erp.connections[0]?.credentials[0]?.apiKey ?? "missing";
    expect(String(first.settings_json)).not.toContain(secret);
    rows = [{ uuid: "w1", properties: first }];
    const read = await store.getTenantConfigFor("t1", "cfg-erp");
    expect(read?.backend.settings.ERP).toEqual(erp);
    await store.saveTenantConfig({
      id: "cfg-erp",
      tenant_id: "t1",
      settings: { ERP: maskErpSecrets(erp) },
    });
    rows = [{ uuid: "w2", properties: at(recorder.inserts, 1, "ERP masked save") }];
    expect((await store.getTenantConfigFor("t1", "cfg-erp"))?.backend.settings.ERP).toEqual(erp);
    expect(await store.getTenantConfigFor("t2", "cfg-erp")).toBeNull();
  });

  it("migrates plaintext nested keys and preserves ERP on unrelated saves", async () => {
    const erp = erpFixture();
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-erp",
          tenant_id: "t1",
          settings_json: JSON.stringify({ ERP: erp }),
        },
      },
    ];
    const store = service();
    expect((await store.getTenantConfigFor("t1", "cfg-erp"))?.backend.settings.ERP).toEqual(erp);
    const migrated = at(recorder.updates, 0, "ERP migration");
    const secret = erp.connections[0]?.credentials[0]?.apiKey ?? "missing";
    expect(String(migrated.properties.settings_json)).not.toContain(secret);
    await store.saveTenantConfig({
      id: "cfg-erp",
      tenant_id: "t1",
      settings: { BASE_MODEL: "changed" },
    });
    rows = [{ uuid: "w2", properties: at(recorder.inserts, 0, "ERP preservation") }];
    const read = await store.getTenantConfigFor("t1", "cfg-erp");
    expect(read?.backend.settings.ERP).toEqual(erp);
    expect(read?.backend.settings.BASE_MODEL).toBe("changed");
  });
});

describe("saving a tenant config", () => {
  it("stores the provider key encrypted", async () => {
    await service().saveTenantConfig({
      id: "cfg-1",
      tenant_id: "t1",
      settings: { API_KEYS: { gemini_api_key: "sk-plaintext-secret" } },
    });

    const raw = at(recorder.inserts, 0, "settings insert").settings_json;
    expect(String(raw)).not.toContain("sk-plaintext-secret");
  });

  it("stores the Weaviate key encrypted", async () => {
    await service().saveTenantConfig({
      id: "cfg-1",
      tenant_id: "t1",
      settings: { WCD_API_KEY: "weaviate-plaintext-secret" },
    });

    const raw = at(recorder.inserts, 0, "settings insert").settings_json;
    expect(String(raw)).not.toContain("weaviate-plaintext-secret");
  });

  it("stores the frontend config's Weaviate key encrypted", async () => {
    await service().saveTenantConfig({
      id: "cfg-1",
      tenant_id: "t1",
      frontend: { save_location_wcd_api_key: "save-location-plaintext" },
    });

    const raw = at(recorder.inserts, 0, "settings insert").frontend_config_json;
    expect(String(raw)).not.toContain("save-location-plaintext");
  });

  it("keeps the stored key when the settings screen sends the mask back", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          tenant_id: "t1",
          settings_json: JSON.stringify({
            API_KEYS: { gemini_api_key: encryptSecret("sk-real-secret") },
          }),
        },
      },
    ];

    await service().saveTenantConfig({
      id: "cfg-1",
      tenant_id: "t1",
      settings: { API_KEYS: { gemini_api_key: maskSecret("sk-real-secret") } },
    });

    const stored = insertedSettings().API_KEYS as Record<string, string>;
    // The mask must not have overwritten the stored key: what comes back out
    // is the key the tenant had before the settings screen was opened.
    expect(decryptSecret(stored.gemini_api_key ?? "")).toBe("sk-real-secret");
  });
});

describe("reading a tenant config", () => {
  it("returns the provider key in the clear", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          settings_json: JSON.stringify({
            API_KEYS: { gemini_api_key: encryptSecret("sk-encrypted-secret") },
          }),
        },
      },
    ];

    const config = await service().getTenantConfig("cfg-1");

    expect(config?.backend.settings.API_KEYS.gemini_api_key).toBe("sk-encrypted-secret");
  });

  it("reads a legacy plaintext row", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          settings_json: JSON.stringify({ API_KEYS: { gemini_api_key: "sk-legacy-plain" } }),
        },
      },
    ];

    const config = await service().getTenantConfig("cfg-1");

    expect(config?.backend.settings.API_KEYS.gemini_api_key).toBe("sk-legacy-plain");
  });

  it("rewrites a legacy plaintext row encrypted", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          settings_json: JSON.stringify({ API_KEYS: { gemini_api_key: "sk-legacy-plain" } }),
        },
      },
    ];

    await service().getTenantConfig("cfg-1");

    const update = at(recorder.updates, 0, "migration update");
    expect(update.id).toBe("w1");
    const written = update.properties.settings_json;
    expect(String(written)).not.toContain("sk-legacy-plain");
  });

  it("leaves an already encrypted row alone", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          settings_json: JSON.stringify({
            API_KEYS: { gemini_api_key: encryptSecret("sk-encrypted-secret") },
          }),
        },
      },
    ];

    await service().getTenantConfig("cfg-1");

    expect(recorder.updates).toEqual([]);
  });
});
