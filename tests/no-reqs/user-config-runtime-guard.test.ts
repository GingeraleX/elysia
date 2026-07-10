/**
 * The cross-tenant runtime guard on the config routes.
 *
 * `runtime.syncFromSettings` retunes the process-wide local inference slots, and
 * the save route additionally hot-swaps them. Those effects belong to the running
 * stack — the caller's own workspace. An OWNER may load and save ANOTHER tenant's
 * config (the per-tenant inspector), but doing so must not retune or restart the
 * stack to the inspected tenant's models. `CallerScope.actingForOther` is the flag
 * that says "the resolved tenant is not the caller's own"; these tests pin that
 * the routes skip the runtime effects exactly when it is set, and keep them when
 * it is not.
 *
 * The real resolver is wired (the prisma row is the authority, as in
 * `user-config-load.test.ts`): the subject here is the guard's decision, so a
 * pre-resolved scope double would prove nothing. The data layer is a double —
 * the question is whether the route touches the runtime, not how Weaviate answers.
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import { createUserConfigReadRoutes } from "../../src/presentation/routes/user-config/read";
import { createUserConfigWriteRoutes } from "../../src/presentation/routes/user-config/write";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";

const SECRET = "user-config-runtime-guard-secret-32-chars";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

// The GGUFs the crafted aliases resolve to (pinned by runtime-state.test.ts), and
// the defaults a fresh RuntimeState holds when no env.local is present.
const FLASH_DEFAULT = "Qwen3.5-4B-Q4_K_M.gguf";
const BRAIN_DEFAULT = "Qwen3.5-9B-Q4_K_M.gguf";
const FLASH_A = "Qwen3.5-0.8B-Q8_0.gguf"; // gemini-2.5-flash-lite
const BRAIN_B = "DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf"; // deepseek-r1-7b

const USERS = [
  { id: "user-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  { id: "user-b", role: "MEMBER", status: "APPROVED", tenantId: TENANT_B },
  { id: "owner", role: "OWNER", status: "APPROVED", tenantId: TENANT_A },
];

// ── prisma mock (the scope guard reads the user row) ─────────────────────────
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        USERS.find((user) => user.id === where.id) ?? null,
    },
  },
}));

// Tenant A's config moves only the flash slot; tenant B's moves brain (and ocr,
// which follows complex). Distinct effects so a stray sync is unmistakable.
const SETTINGS_A = {
  LOCAL_BASE_MODEL: "gemini-2.5-flash-lite",
  LOCAL_COMPLEX_MODEL: "",
  LOCAL_OCR_MODEL: null,
};
const SETTINGS_B = {
  LOCAL_BASE_MODEL: "",
  LOCAL_COMPLEX_MODEL: "deepseek-r1-7b",
  LOCAL_OCR_MODEL: null,
};
// A save that names no alias: syncFromSettings still runs (and is counted), but
// the hot-swap arm has nothing to spawn, so no process is touched.
const NO_ALIASES = { LOCAL_BASE_MODEL: "", LOCAL_COMPLEX_MODEL: "", LOCAL_OCR_MODEL: null };

interface Row {
  tenantId: string;
  configId: string;
  settings: Record<string, unknown>;
}

const ROWS: Row[] = [
  { tenantId: TENANT_A, configId: "config-a", settings: SETTINGS_A },
  { tenantId: TENANT_B, configId: "config-b", settings: SETTINGS_B },
];

interface ServiceCall {
  method: string;
  args: unknown[];
}

function fakeService(rows: Row[] = ROWS) {
  const calls: ServiceCall[] = [];
  const docOf = (row: Row) =>
    defaultBackendConfig(row.configId, {
      settings: { ...defaultBackendConfig(row.configId).settings, ...row.settings },
    });

  const service = {
    getUserTenants: async (userId: string) => {
      const tenantId = USERS.find((user) => user.id === userId)?.tenantId;
      return tenantId ? [{ tenant_id: tenantId }] : [];
    },
    getShowcaseTenantId: async (): Promise<string | null> => SHOWCASE,
    getTenantConfigs: async (tenantId: string) => {
      calls.push({ method: "getTenantConfigs", args: [tenantId] });
      return rows
        .filter((row) => row.tenantId === tenantId)
        .map((row) => ({ uuid: row.configId, is_default: true }));
    },
    getTenantConfigFor: async (tenantId: string, configId: string) => {
      calls.push({ method: "getTenantConfigFor", args: [tenantId, configId] });
      const row = rows.find((entry) => entry.tenantId === tenantId && entry.configId === configId);
      if (!row) return null;
      return {
        backend: docOf(row),
        frontend: defaultFrontendConfig(),
        weaviate_id: `weaviate-${configId}`,
      };
    },
    getTenantConfig: async (configId: string) => {
      calls.push({ method: "getTenantConfig", args: [configId] });
      const row = rows.find((entry) => entry.configId === configId);
      return row ? { backend: docOf(row), frontend: defaultFrontendConfig() } : null;
    },
    clearDefaultConfigs: async (tenantId: string, keepId: string) => {
      calls.push({ method: "clearDefaultConfigs", args: [tenantId, keepId] });
    },
    saveTenantConfig: async (doc: unknown) => {
      calls.push({ method: "saveTenantConfig", args: [doc] });
    },
  };

  return { service, calls };
}

function readApp(service: unknown, runtime: RuntimeState): DecoratedApp {
  const app = createBase(SECRET, true);
  createUserConfigReadRoutes(app, service as WeaviateService, runtime);
  return app;
}

function writeApp(service: unknown, runtime: RuntimeState): DecoratedApp {
  const app = createBase(SECRET, true);
  createUserConfigWriteRoutes(app, service as WeaviateService, runtime);
  return app;
}

async function token(userId: string, role = "MEMBER") {
  return new SignJWT({ userId, email: `${userId}@example.test`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

const jsonPost = (path: string, headers: Record<string, string>, body: unknown) =>
  new Request(`http://test.local${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://test.local${path}`, { headers });

// A fresh RuntimeState reads PROCESSING_MODE and env.local at construction; clear
// them so every test starts from the known default slots in cloud mode.
const ENV_KEYS = ["PROCESSING_MODE", "AGENTS_ENV_FILE", "AGENTS_SCRIPT", "JWT_SECRET"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.JWT_SECRET = SECRET;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("config READ routes and the process-wide runtime slots", () => {
  it("a member loading their own config retunes the slots", async () => {
    const { service } = fakeService();
    const runtime = new RuntimeState();
    const app = readApp(service, runtime);

    const res = await app.handle(
      jsonPost("/user/config/user-a/config-a/load", bearer(await token("user-a")), {}),
    );

    expect(res.status).toBe(200);
    expect(runtime.slotModel("flash")).toBe(FLASH_A);
  });

  it("🔒 an OWNER loading another tenant's config leaves the slots alone", async () => {
    const { service, calls } = fakeService();
    const runtime = new RuntimeState();
    const app = readApp(service, runtime);

    const res = await app.handle(
      jsonPost("/user/config/user-b/config-b/load", bearer(await token("owner", "OWNER")), {}),
    );

    // The foreign config is read and returned — the inspector works — but the
    // running stack is not retuned to tenant B's models.
    expect(res.status).toBe(200);
    expect(calls.find((call) => call.method === "getTenantConfigFor")?.args).toEqual([
      TENANT_B,
      "config-b",
    ]);
    expect(runtime.slotModel("brain")).toBe(BRAIN_DEFAULT);
    expect(runtime.slotModel("flash")).toBe(FLASH_DEFAULT);
  });

  it("an OWNER loading their own config still retunes the slots", async () => {
    const { service } = fakeService();
    const runtime = new RuntimeState();
    const app = readApp(service, runtime);

    const res = await app.handle(
      jsonPost("/user/config/owner/config-a/load", bearer(await token("owner", "OWNER")), {}),
    );

    expect(res.status).toBe(200);
    expect(runtime.slotModel("flash")).toBe(FLASH_A);
  });

  it("🔒 the single-config GET skips the sync for another tenant", async () => {
    const { service } = fakeService();
    const runtime = new RuntimeState();
    const app = readApp(service, runtime);

    const res = await app.handle(
      get("/user/config/user-b/config-b", bearer(await token("owner", "OWNER"))),
    );

    expect(res.status).toBe(200);
    expect(runtime.slotModel("brain")).toBe(BRAIN_DEFAULT);
  });

  it("🔒 the current-config GET skips the sync for another tenant", async () => {
    const { service } = fakeService();
    const runtime = new RuntimeState();
    const app = readApp(service, runtime);

    const res = await app.handle(get("/user/config/user-b", bearer(await token("owner", "OWNER"))));

    expect(res.status).toBe(200);
    expect(runtime.slotModel("brain")).toBe(BRAIN_DEFAULT);
  });
});

describe("config SAVE route and the process-wide runtime slots", () => {
  const saveBody = (configId: string) => ({
    name: "Saved",
    config: defaultBackendConfig(configId, {
      settings: { ...defaultBackendConfig(configId).settings, ...NO_ALIASES },
    }),
    frontend_config: defaultFrontendConfig(),
  });

  it("🔒 an OWNER saving another tenant's config does not touch the runtime", async () => {
    const { service, calls } = fakeService();
    const runtime = new RuntimeState();
    runtime.setProcessingMode("local");
    const sync = spyOn(runtime, "syncFromSettings");
    const app = writeApp(service, runtime);

    const res = await app.handle(
      jsonPost(
        "/user/config/user-b/config-b",
        bearer(await token("owner", "OWNER")),
        saveBody("config-b"),
      ),
    );

    expect(res.status).toBe(200);
    // The save itself still happens — only the process-wide runtime effect is skipped.
    expect(calls.some((call) => call.method === "saveTenantConfig")).toBe(true);
    expect(sync.mock.calls.length).toBe(0);
  });

  it("an OWNER saving their own config still syncs the runtime", async () => {
    const { service } = fakeService();
    const runtime = new RuntimeState();
    runtime.setProcessingMode("local");
    const sync = spyOn(runtime, "syncFromSettings");
    const app = writeApp(service, runtime);

    const res = await app.handle(
      jsonPost(
        "/user/config/owner/config-a",
        bearer(await token("owner", "OWNER")),
        saveBody("config-a"),
      ),
    );

    expect(res.status).toBe(200);
    expect(sync.mock.calls.length).toBe(1);
  });
});
