/**
 * The per-tenant processing mode, read and written through the config port.
 *
 * `tenant-mode.ts` is the whole of the cloud/local switch's new home: the mode
 * lives in `Settings.PROCESSING_MODE` of the tenant's active config, so a switch
 * is the mode the next chat turn runs in. Beside it, in the same row, sits
 * `Settings.SHOW_MODE_SWITCH` — whether the tenant's sidebar offers that switch
 * at all. These tests pin the two decisions the module makes — which config is
 * the tenant's (the default, else the first), and what counts as a stored mode
 * (only the two the domain knows) — plus the flag's own rule (a tenant that
 * saved nothing keeps the switch it has today) and the write's contract: it
 * carries the mode and nothing else, preserves the default flag, and seeds a
 * default config for a tenant that has none.
 *
 * The data layer is a recording double. The subject is the module's choice of
 * config and its narrowing, not how Weaviate answers; the scoped accessor is
 * asserted directly so a regression to the unscoped read is unmistakable.
 */
import { describe, expect, it } from "bun:test";
import {
  readTenantMode,
  readTenantModeSettings,
  writeTenantMode,
} from "../../src/application/tenancy/tenant-mode";
import type { ConfigPort } from "../../src/presentation/routes/route-deps";
import { defined } from "../support/narrow";

interface Row {
  tenantId: string;
  configId: string;
  isDefault: boolean;
  /** The stored PROCESSING_MODE — unknown on purpose: a corrupt row is a case. */
  mode?: unknown;
  /** The stored SHOW_MODE_SWITCH — absent on purpose: an untouched tenant is a case. */
  showModeSwitch?: unknown;
  /** When false the row lists without a uuid, so it cannot be loaded. */
  hasUuid?: boolean;
}

function configDouble(rows: Row[]) {
  const lists: string[] = [];
  const scopedReads: [string, string][] = [];
  const unscopedReads: string[] = [];
  const saves: Record<string, unknown>[] = [];

  const loaded = (row: Row) => ({
    backend: { settings: { PROCESSING_MODE: row.mode, SHOW_MODE_SWITCH: row.showModeSwitch } },
    frontend: {},
  });

  const port = {
    getTenantConfigs: async (tenantId: string) => {
      lists.push(tenantId);
      return rows
        .filter((row) => row.tenantId === tenantId)
        .map((row) => ({
          uuid: row.hasUuid === false ? undefined : row.configId,
          is_default: row.isDefault,
        }));
    },
    getTenantConfigFor: async (tenantId: string, configId: string) => {
      scopedReads.push([tenantId, configId]);
      const row = rows.find((r) => r.tenantId === tenantId && r.configId === configId);
      return row ? loaded(row) : null;
    },
    getTenantConfig: async (configId: string) => {
      unscopedReads.push(configId);
      const row = rows.find((r) => r.configId === configId);
      return row ? loaded(row) : null;
    },
    saveTenantConfig: async (doc: Record<string, unknown>) => {
      saves.push(doc);
    },
  } as unknown as ConfigPort;

  return { port, lists, scopedReads, unscopedReads, saves };
}

describe("readTenantMode", () => {
  it("returns the tenant's stored mode over the deployment fallback", async () => {
    const { port } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local" },
    ]);
    expect(await readTenantMode(port, "t", "cloud")).toBe("local");
  });

  it("reads through the tenant-scoped accessor, never the unscoped one", async () => {
    const { port, scopedReads, unscopedReads } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local" },
    ]);
    await readTenantMode(port, "t", "cloud");
    expect(scopedReads).toEqual([["t", "c"]]);
    expect(unscopedReads).toEqual([]);
  });

  it("falls back when the tenant has no config", async () => {
    const { port } = configDouble([]);
    expect(await readTenantMode(port, "t", "local")).toBe("local");
  });

  it("falls back when the active row has no uuid to load", async () => {
    const { port, scopedReads } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local", hasUuid: false },
    ]);
    expect(await readTenantMode(port, "t", "cloud")).toBe("cloud");
    expect(scopedReads).toEqual([]);
  });

  it("falls back when the stored value is not a processing mode", async () => {
    const { port } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "quantum" },
    ]);
    expect(await readTenantMode(port, "t", "local")).toBe("local");
  });

  it("falls back when PROCESSING_MODE is absent", async () => {
    const { port } = configDouble([{ tenantId: "t", configId: "c", isDefault: true }]);
    expect(await readTenantMode(port, "t", "cloud")).toBe("cloud");
  });

  it("prefers the default config over the first listed", async () => {
    const { port, scopedReads } = configDouble([
      { tenantId: "t", configId: "first", isDefault: false, mode: "cloud" },
      { tenantId: "t", configId: "default", isDefault: true, mode: "local" },
    ]);
    expect(await readTenantMode(port, "t", "cloud")).toBe("local");
    expect(scopedReads).toEqual([["t", "default"]]);
  });
});

describe("readTenantModeSettings", () => {
  it("returns the tenant's stored mode and switch flag together", async () => {
    const { port } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local", showModeSwitch: false },
    ]);
    expect(await readTenantModeSettings(port, "t", "cloud")).toEqual({
      mode: "local",
      showModeSwitch: false,
    });
  });

  it("shows the switch when the tenant never saved the flag", async () => {
    // Absence means shown: every tenant has the switch today, and a key that
    // only exists in new configs could not take it away from them.
    const { port } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local" },
    ]);
    expect((await readTenantModeSettings(port, "t", "cloud")).showModeSwitch).toBe(true);
  });

  it("shows the switch when the tenant stored something that is not a flag", async () => {
    const { port } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local", showModeSwitch: "off" },
    ]);
    expect((await readTenantModeSettings(port, "t", "cloud")).showModeSwitch).toBe(true);
  });

  it("falls back to the deployment mode and a shown switch when the tenant has no config", async () => {
    const { port } = configDouble([]);
    expect(await readTenantModeSettings(port, "t", "local")).toEqual({
      mode: "local",
      showModeSwitch: true,
    });
  });

  it("reads through the tenant-scoped accessor, never the unscoped one", async () => {
    const { port, scopedReads, unscopedReads } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "local", showModeSwitch: false },
    ]);
    await readTenantModeSettings(port, "t", "cloud");
    expect(scopedReads).toEqual([["t", "c"]]);
    expect(unscopedReads).toEqual([]);
  });

  it("reads the flag from the default config, not from the first listed", async () => {
    const { port, scopedReads } = configDouble([
      { tenantId: "t", configId: "first", isDefault: false, mode: "cloud", showModeSwitch: true },
      { tenantId: "t", configId: "default", isDefault: true, mode: "local", showModeSwitch: false },
    ]);
    expect((await readTenantModeSettings(port, "t", "cloud")).showModeSwitch).toBe(false);
    expect(scopedReads).toEqual([["t", "default"]]);
  });
});

describe("writeTenantMode", () => {
  it("saves the mode into the active config, preserving its id and default flag", async () => {
    const { port, saves } = configDouble([
      { tenantId: "t", configId: "c", isDefault: true, mode: "cloud" },
    ]);
    const saved = await writeTenantMode(port, "t", "user-1", "local");
    expect(saved).toBe("local");
    expect(saves).toHaveLength(1);
    expect(saves[0]).toEqual({
      id: "c",
      tenant_id: "t",
      user_id: "user-1",
      is_default: true,
      settings: { PROCESSING_MODE: "local" },
    });
  });

  it("carries only PROCESSING_MODE, leaving every other setting to the merge", async () => {
    const { port, saves } = configDouble([
      { tenantId: "t", configId: "c", isDefault: false, mode: "cloud" },
    ]);
    await writeTenantMode(port, "t", "user-1", "local");
    expect(defined(saves[0]).settings).toEqual({ PROCESSING_MODE: "local" });
    expect(defined(saves[0]).is_default).toBe(false);
  });

  it("seeds a default config when the tenant has none", async () => {
    const { port, saves } = configDouble([]);
    const saved = await writeTenantMode(port, "t", "user-1", "local");
    expect(saved).toBe("local");
    expect(saves).toHaveLength(1);
    const doc = defined(saves[0]);
    expect(doc.tenant_id).toBe("t");
    expect(doc.user_id).toBe("user-1");
    expect(doc.is_default).toBe(true);
    expect(doc.name).toBe("Default");
    expect(doc.settings).toEqual({ PROCESSING_MODE: "local" });
    expect(typeof doc.id).toBe("string");
  });

  it("writes into the default config, not the first listed", async () => {
    const { port, saves } = configDouble([
      { tenantId: "t", configId: "first", isDefault: false, mode: "cloud" },
      { tenantId: "t", configId: "default", isDefault: true, mode: "cloud" },
    ]);
    await writeTenantMode(port, "t", "user-1", "local");
    expect(defined(saves[0]).id).toBe("default");
  });
});
