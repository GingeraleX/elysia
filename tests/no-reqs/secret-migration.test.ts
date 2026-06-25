/**
 * The boot migration — the rows written before encryption existed.
 *
 * A deployment that upgrades to a build with encryption at rest has tenant
 * configs sitting in Weaviate in the clear. The read path rewrites a row when
 * somebody reads it, but a row nobody reads would stay in the clear forever,
 * so the boot sweeps the collection.
 *
 * These tests pin what the sweep does and — just as importantly — what it does
 * not do: a row that is already encrypted is left exactly as it is.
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
import { encryptSecret } from "../../src/infrastructure/crypto/secrets";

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

const { migratePlaintextSecrets } =
  await import("../../src/infrastructure/weaviate/secret-migration");

const storedRow = (uuid: string, properties: Record<string, unknown>): StoredRow => ({
  uuid,
  properties: { uuid, tenant_id: "t1", ...properties },
});

beforeEach(() => {
  rows = [];
  recorder = createTenantConfigRecorder();
});

describe("the boot migration", () => {
  it("rewrites a row whose provider key is in the clear", async () => {
    rows = [
      storedRow("cfg-1", {
        settings_json: JSON.stringify({ API_KEYS: { gemini_api_key: "sk-legacy-plain" } }),
      }),
    ];

    const report = await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    expect(report.rewritten).toBe(1);
    const update = at(recorder.updates, 0, "migration update");
    expect(update.id).toBe("cfg-1");
    expect(String(update.properties.settings_json)).not.toContain("sk-legacy-plain");
  });

  it("rewrites a row whose Weaviate key is in the clear", async () => {
    rows = [
      storedRow("cfg-1", { settings_json: JSON.stringify({ WCD_API_KEY: "weaviate-plain" }) }),
    ];

    await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    const update = at(recorder.updates, 0, "migration update");
    expect(String(update.properties.settings_json)).not.toContain("weaviate-plain");
  });

  it("rewrites the frontend config's key too", async () => {
    rows = [
      storedRow("cfg-1", {
        frontend_config_json: JSON.stringify({ save_location_wcd_api_key: "save-plain" }),
      }),
    ];

    await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    const update = at(recorder.updates, 0, "migration update");
    expect(String(update.properties.frontend_config_json)).not.toContain("save-plain");
  });

  it("leaves an already encrypted row alone", async () => {
    rows = [
      storedRow("cfg-1", {
        settings_json: JSON.stringify({
          API_KEYS: { gemini_api_key: encryptSecret("sk-encrypted") },
        }),
      }),
    ];

    const report = await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    expect(report.rewritten).toBe(0);
    expect(recorder.updates).toEqual([]);
  });

  it("leaves a row with no credentials alone", async () => {
    rows = [storedRow("cfg-1", { settings_json: JSON.stringify({ BASE_MODEL: "qwen" }) })];

    const report = await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    expect(report.rewritten).toBe(0);
    expect(recorder.updates).toEqual([]);
  });

  it("reports how many rows it saw", async () => {
    rows = [
      storedRow("cfg-1", { settings_json: JSON.stringify({ BASE_MODEL: "qwen" }) }),
      storedRow("cfg-2", { settings_json: JSON.stringify({ BASE_MODEL: "qwen" }) }),
    ];

    const report = await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    expect(report.rows).toBe(2);
  });

  it("sweeps past the first page", async () => {
    rows = Array.from({ length: 101 }, (_, index) =>
      storedRow(`cfg-${index}`, {
        settings_json: JSON.stringify({ API_KEYS: { gemini_api_key: `sk-plain-${index}` } }),
      }),
    );

    const report = await migratePlaintextSecrets({
      getClient: async () => makeTenantConfigClient(fixture) as never,
    });

    expect(report.rows).toBe(101);
    expect(report.rewritten).toBe(101);
    expect(recorder.updates).toHaveLength(101);
  });
});
