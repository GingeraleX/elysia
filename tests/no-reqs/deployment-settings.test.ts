/**
 * deployment-settings.test.ts — the owner's settings, persisted and applied.
 *
 * The row is the authority across a restart; the logger's policy is the
 * authority within the process. Two things must therefore hold: a write reaches
 * the row *and* the policy, and a boot with a row runs at that row's level rather
 * than at the environment's.
 *
 * The store is exercised against a mocked prisma, so what is under test is the
 * upsert and the read — not PostgreSQL.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
  peekLoggingPolicy,
  peekTenantLoggingPolicy,
  setLoggingPolicy,
} from "../../src/shared/pipeline-logger";

interface Row {
  id: string;
  loggingLevel: string;
  enableDetailedLogging: boolean;
}

const ROWS = new Map<string, Row>();
let upserts: Array<{ where: { id: string }; create: Row; update: Partial<Row> }> = [];

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    deploymentSettings: {
      findUnique: async ({ where }: { where: { id: string } }) => ROWS.get(where.id) ?? null,
      findMany: async () => [...ROWS.values()],
      upsert: async (args: { where: { id: string }; create: Row; update: Partial<Row> }) => {
        upserts.push(args);
        const row = { ...args.create, ...args.update, id: args.where.id };
        ROWS.set(args.where.id, row);
        return row;
      },
    },
  },
}));

const { createDeploymentSettingsStore, loadDeploymentSettings, DEPLOYMENT_SETTINGS_ID } =
  await import("../../src/infrastructure/persistence/repositories/deployment-settings-repository");

beforeEach(() => {
  ROWS.clear();
  upserts = [];
});

afterEach(() => {
  setLoggingPolicy({ loggingLevel: "info", enableDetailedLogging: false });
});

describe("the persisted row", () => {
  it("reads nothing when the deployment has never been edited", async () => {
    // Absent is not "info": it means the environment still decides, so the
    // caller must be able to tell the two apart.
    expect(await createDeploymentSettingsStore().read()).toBeNull();
  });

  it("writes one row under the singleton id", async () => {
    const saved = await createDeploymentSettingsStore().write({
      loggingLevel: "warn",
      enableDetailedLogging: true,
    });
    expect(saved).toEqual({ loggingLevel: "warn", enableDetailedLogging: true });
    expect(upserts.length).toBe(1);
    expect(upserts[0]?.where.id).toBe(DEPLOYMENT_SETTINGS_ID);
  });

  it("reads back what it wrote", async () => {
    const store = createDeploymentSettingsStore();
    await store.write({ loggingLevel: "error", enableDetailedLogging: true });
    expect(await store.read()).toEqual({ loggingLevel: "error", enableDetailedLogging: true });
  });

  it("keeps a single row across repeated writes", async () => {
    const store = createDeploymentSettingsStore();
    await store.write({ loggingLevel: "warn" });
    await store.write({ loggingLevel: "debug" });
    expect(upserts.length).toBe(2);
    expect(upserts.every((u) => u.where.id === DEPLOYMENT_SETTINGS_ID)).toBe(true);
    expect(await store.read()).toEqual({ loggingLevel: "debug", enableDetailedLogging: false });
  });

  it("drops a level the union does not carry rather than storing it", async () => {
    // A row is read at every boot. A junk level there would silence the process
    // for as long as nobody notices, so it never gets written.
    const saved = await createDeploymentSettingsStore().write({
      loggingLevel: "loud" as never,
    });
    expect(saved.loggingLevel).toBe("info");
  });
});

describe("the boot", () => {
  it("leaves the environment's policy alone when there is no row", async () => {
    setLoggingPolicy({ loggingLevel: "debug", enableDetailedLogging: true });
    await loadDeploymentSettings();
    expect(peekLoggingPolicy()).toEqual({ loggingLevel: "debug", enableDetailedLogging: true });
  });

  it("runs at the level the owner saved, over the environment's", async () => {
    setLoggingPolicy({ loggingLevel: "debug", enableDetailedLogging: true });
    await createDeploymentSettingsStore().write({
      loggingLevel: "error",
      enableDetailedLogging: false,
    });
    await loadDeploymentSettings();
    expect(peekLoggingPolicy()).toEqual({ loggingLevel: "error", enableDetailedLogging: false });
  });
});

describe("per-tenant rows", () => {
  it("writes a tenant row under the tenant id, leaving the deployment alone", async () => {
    const store = createDeploymentSettingsStore();
    const saved = await store.write({ loggingLevel: "warn" }, "tenant-a");
    expect(saved).toEqual({ loggingLevel: "warn", enableDetailedLogging: false });
    expect(upserts[0]?.where.id).toBe("tenant-a");
    expect(await store.read("tenant-a")).toEqual({
      loggingLevel: "warn",
      enableDetailedLogging: false,
    });
    // The deployment default has never been edited, so it still has no row.
    expect(await store.read()).toBeNull();
  });

  it("merges a tenant's partial write against the default it inherits", async () => {
    setLoggingPolicy({ loggingLevel: "debug", enableDetailedLogging: true });
    const store = createDeploymentSettingsStore();
    // No tenant row yet: the base is the deployment default the tenant runs at.
    const saved = await store.write({ loggingLevel: "error" }, "tenant-a");
    expect(saved).toEqual({ loggingLevel: "error", enableDetailedLogging: true });
  });

  it("loads every tenant row into its own policy at boot", async () => {
    const store = createDeploymentSettingsStore();
    await store.write({ loggingLevel: "error", enableDetailedLogging: true }, "tenant-a");
    await store.write({ loggingLevel: "warn" }, "tenant-b");
    await loadDeploymentSettings();
    expect(peekTenantLoggingPolicy("tenant-a")).toEqual({
      loggingLevel: "error",
      enableDetailedLogging: true,
    });
    expect(peekTenantLoggingPolicy("tenant-b")).toEqual({
      loggingLevel: "warn",
      enableDetailedLogging: false,
    });
  });
});
