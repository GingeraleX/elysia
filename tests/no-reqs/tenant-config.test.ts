/**
 * Tenant configs — the BackendConfig + FrontendConfig rows in the TenantConfig
 * collection.
 *
 * These are characterisation tests: they were written and run green against
 * WeaviateService *before* the store was extracted, so the assertions describe
 * the behaviour that existed, not behaviour invented alongside the move. They
 * drive the class through a fake v3 client, which is also what keeps them
 * offline.
 *
 * Two rules here are load-bearing beyond their line count:
 *   - saving replaces the row (delete + insert), so `created_at` has to be
 *     carried over by hand or every save re-dates the config;
 *   - clearing the default flag must be a PATCH. The old PUT-based updater
 *     replaced every property it was not given, nulling config_name, tenant_id
 *     and settings_json along with the flag.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { at, defined } from "../support/narrow";
import {
  createTenantConfigRecorder,
  makeTenantConfigClient,
  type StoredRow,
  type TenantConfigFixture,
  type TenantConfigRecorder,
} from "../support/tenant-config-fake";

let rows: StoredRow[] = [];
let recorder: TenantConfigRecorder = createTenantConfigRecorder();

/**
 * The fake client reads the module's current rows and recorder, so a test can
 * replace either between cases without rebuilding the client.
 */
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
const { defaultSettings } = await import("../../src/domain/config/defaults");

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
  recorder = { filters: [], queries: [], inserts: [], updates: [], deletes: [] };
});

describe("getTenantConfigs", () => {
  it("reads the tenant's configs and maps the row fields", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          tenant_id: "t1",
          user_id: "u1",
          config_name: "Mine",
          is_default: true,
          created_at: "2024-01-01T00:00:00.000Z",
          updated_at: "2024-02-01T00:00:00.000Z",
        },
      },
      { uuid: "w2", properties: { uuid: "cfg-2", tenant_id: "other" } },
    ];

    const configs = await service().getTenantConfigs("t1");

    expect(configs).toHaveLength(1);
    expect(configs[0]).toEqual({
      uuid: "cfg-1",
      tenant_id: "t1",
      user_id: "u1",
      config_name: "Mine",
      is_default: true,
      created_at: "2024-01-01T00:00:00.000Z",
      updated_at: "2024-02-01T00:00:00.000Z",
      _additional: { id: "w1" },
    });
    expect(recorder.filters).toEqual([["tenant_id", "t1"]]);
  });
});

describe("getTenantConfig", () => {
  it("returns null when the config does not exist", async () => {
    expect(await service().getTenantConfig("missing")).toBeNull();
    expect(recorder.queries).toEqual([
      { filters: { property: "uuid", value: "missing" }, limit: 1 },
    ]);
  });

  it("lays the stored settings over the defaults and reports the object id", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          config_name: "Mine",
          settings_json: '{"BASE_MODEL":"stored-model"}',
          frontend_config_json: '{"tree_timeout":42}',
          created_at: "2024-01-01T00:00:00.000Z",
        },
      },
    ];

    const config = await service().getTenantConfig("cfg-1");

    expect(config?.backend.name).toBe("Mine");
    expect(config?.backend.settings.BASE_MODEL).toBe("stored-model");
    // Untouched keys come from the defaults, not from the row.
    expect(config?.backend.settings.CLOUD_BASE_PROVIDER).toBe("arcanode");
    expect(config?.frontend.tree_timeout).toBe(42);
    expect(config?.weaviate_id).toBe("w1");
    expect(config?.created_at).toBe("2024-01-01T00:00:00.000Z");
  });

  it("falls back to defaults when the stored JSON is malformed", async () => {
    rows = [{ uuid: "w1", properties: { uuid: "cfg-1", settings_json: "{not json" } }];

    const config = await service().getTenantConfig("cfg-1");

    expect(config?.backend.name).toBe("New Config");
    expect(config?.backend.settings.CLOUD_BASE_PROVIDER).toBe("arcanode");
  });
});

describe("getTenantConfigFor", () => {
  it("reads a config the tenant owns", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          tenant_id: "t1",
          config_name: "Mine",
          settings_json: '{"BASE_MODEL":"stored-model"}',
        },
      },
    ];

    const config = await service().getTenantConfigFor("t1", "cfg-1");

    expect(config?.backend.name).toBe("Mine");
    expect(config?.backend.settings.BASE_MODEL).toBe("stored-model");
  });

  it("🔒 CRITICAL: does not read a config another tenant owns", async () => {
    rows = [
      {
        uuid: "w1",
        properties: { uuid: "cfg-1", tenant_id: "t1", config_name: "Mine" },
      },
    ];

    expect(await service().getTenantConfigFor("other", "cfg-1")).toBeNull();
  });

  it("asks for the config AND the tenant, so the row is never read on its own", async () => {
    rows = [];

    await service().getTenantConfigFor("t1", "cfg-1");

    expect(recorder.filters).toEqual([
      ["uuid", "cfg-1"],
      ["tenant_id", "t1"],
    ]);
  });
});

describe("saveTenantConfig", () => {
  it("inserts a fresh row with defaults and reports the new object id", async () => {
    const before = Date.now();

    const result = await service().saveTenantConfig({ id: "cfg-9", tenant_id: "t1" });

    expect(result).toEqual({ id: "new-uuid" });
    const row = recorder.inserts[0];
    expect(defined(row).uuid).toBe("cfg-9");
    expect(defined(row).tenant_id).toBe("t1");
    expect(defined(row).user_id).toBe("");
    expect(defined(row).config_name).toBe("New Config");
    expect(defined(row).is_default).toBe(false);
    expect(insertedSettings().CLOUD_BASE_PROVIDER).toBe("arcanode");
    expect(defined(row).created_at).toBe(defined(row).updated_at);
    expect(Math.abs(Date.parse(String(defined(row).created_at)) - before)).toBeLessThan(5000);
    expect(recorder.deletes).toEqual([]);
  });

  it("replaces an existing row and carries created_at over", async () => {
    rows = [
      {
        uuid: "w1",
        properties: {
          uuid: "cfg-1",
          tenant_id: "t1",
          config_name: "Mine",
          settings_json: '{"BASE_MODEL":"stored-model"}',
          created_at: "2024-01-01T00:00:00.000Z",
        },
      },
    ];

    await service().saveTenantConfig({ id: "cfg-1", tenant_id: "t1", name: "Renamed" });

    expect(recorder.deletes).toEqual(["w1"]);
    const row = recorder.inserts[0];
    expect(defined(row).config_name).toBe("Renamed");
    expect(defined(row).created_at).toBe("2024-01-01T00:00:00.000Z");
    expect(defined(row).updated_at).not.toBe("2024-01-01T00:00:00.000Z");
    // The stored settings survived the replace.
    expect(insertedSettings().BASE_MODEL).toBe("stored-model");
  });

  it("lets config.settings win over backend.settings, which wins over the stored value", async () => {
    rows = [
      {
        uuid: "w1",
        properties: { uuid: "cfg-1", settings_json: '{"BASE_MODEL":"stored-model"}' },
      },
    ];

    await service().saveTenantConfig({
      id: "cfg-1",
      tenant_id: "t1",
      backend: { settings: defaultSettings({ BASE_MODEL: "backend-model" }) },
    });
    expect(insertedSettings().BASE_MODEL).toBe("backend-model");

    recorder.inserts = [];
    await service().saveTenantConfig({
      id: "cfg-1",
      tenant_id: "t1",
      backend: { settings: defaultSettings({ BASE_MODEL: "backend-model" }) },
      settings: { BASE_MODEL: "top-level" },
    });
    expect(insertedSettings().BASE_MODEL).toBe("top-level");
  });
});

describe("deleteTenantConfig", () => {
  it("refuses to delete a config that does not exist", async () => {
    await expect(service().deleteTenantConfig("missing")).rejects.toThrow(
      "Config not found: missing",
    );
    expect(recorder.deletes).toEqual([]);
  });

  it("deletes by the object id, not the logical id", async () => {
    rows = [{ uuid: "w1", properties: { uuid: "cfg-1" } }];

    await service().deleteTenantConfig("cfg-1");

    expect(recorder.deletes).toEqual(["w1"]);
  });
});

describe("clearDefaultConfigs", () => {
  it("patches the flag on other defaults and leaves everything else alone", async () => {
    rows = [
      { uuid: "w1", properties: { uuid: "cfg-1", tenant_id: "t1", is_default: true } },
      { uuid: "w2", properties: { uuid: "cfg-2", tenant_id: "t1", is_default: true } },
      { uuid: "w3", properties: { uuid: "cfg-3", tenant_id: "t1", is_default: false } },
      // No object id: it was never stored with one, so it cannot be addressed.
      { uuid: "", properties: { uuid: "cfg-4", tenant_id: "t1", is_default: true } },
    ];

    await service().clearDefaultConfigs("t1", "cfg-2");

    expect(recorder.updates).toEqual([{ id: "w1", properties: { is_default: false } }]);
    expect(recorder.deletes).toEqual([]);
    expect(recorder.inserts).toEqual([]);
  });

  it("does nothing when the tenant has no configs", async () => {
    await service().clearDefaultConfigs("t1", "cfg-2");

    expect(recorder.updates).toEqual([]);
  });
});
