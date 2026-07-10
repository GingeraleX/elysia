/**
 * The config LOAD route — one handler, two verbs.
 *
 * Upstream serves `POST /user/config/{user_id}/{config_id}/load` beside the
 * GET; Enviria had the GET only, and the roadmap asks for one more verb that
 * shares the GET's implementation so the two cannot drift apart.
 *
 * The route addresses a config by id in a class every tenant shares, so the
 * tenant has to be part of the question: a config id alone must never be
 * enough to read another tenant's settings. Two things are therefore pinned
 * here — the two verbs answer identically, and neither of them reads a config
 * outside the tenant the caller resolved to.
 *
 * The data layer is a double: the tests are about which question the route
 * asks, not about how Weaviate answers it. The store's own scoping is proved
 * in `tenant-config.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import { createUserConfigReadRoutes } from "../../src/presentation/routes/user-config/read";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";

const SECRET = "user-config-load-secret-at-least-32-chars";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

const USERS = [
  { id: "user-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  { id: "user-b", role: "MEMBER", status: "APPROVED", tenantId: TENANT_B },
  { id: "owner", role: "OWNER", status: "APPROVED", tenantId: null },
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

/** A config row, and the tenant that owns it. */
interface ConfigRow {
  tenantId: string;
  configId: string;
}

interface ServiceCall {
  method: string;
  args: unknown[];
}

/**
 * The data layer double.
 *
 * `getTenantConfigFor` answers only for a config the tenant owns — the same
 * contract the store implements — so a route that asks about the wrong tenant
 * gets the same "not found" a wrong id gets.
 */
function fakeService(rows: ConfigRow[] = [{ tenantId: TENANT_A, configId: "config-a" }]) {
  const calls: ServiceCall[] = [];

  // The stored document is built once and handed back unchanged, the way a
  // stored row is: `defaultSettings()` mints a fresh SETTINGS_ID on every
  // call, so a double that rebuilt it per read would make two reads of the
  // same config differ — which is not what the store does.
  const documents = new Map<string, ReturnType<typeof defaultBackendConfig>>();
  const documentOf = (configId: string) => {
    const existing = documents.get(configId);
    if (existing) return existing;
    const created = defaultBackendConfig(configId);
    documents.set(configId, created);
    return created;
  };

  const service = {
    getUserTenants: async (userId: string) => {
      const tenantId = USERS.find((user) => user.id === userId)?.tenantId;
      return tenantId ? [{ tenant_id: tenantId }] : [];
    },
    getShowcaseTenantId: async (): Promise<string | null> => SHOWCASE,
    getTenantConfigFor: async (tenantId: string, configId: string) => {
      calls.push({ method: "getTenantConfigFor", args: [tenantId, configId] });
      const row = rows.find((entry) => entry.tenantId === tenantId && entry.configId === configId);
      if (!row) return null;
      return {
        backend: documentOf(configId),
        frontend: defaultFrontendConfig(),
        weaviate_id: `weaviate-${configId}`,
      };
    },
  };

  return { service, calls };
}

/**
 * The app under test.
 *
 * One erasure, where the double enters: the factory is typed against the real
 * service, and a three-method double for it is not expressible without one.
 */
function appWith(service: unknown): DecoratedApp {
  const double = service as WeaviateService;
  const app = createBase(SECRET, true);
  createUserConfigReadRoutes(app, double, new RuntimeState());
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

const LOAD_PATH = "/user/config/user-a/config-a/load";

function load(app: DecoratedApp, method: "GET" | "POST", headers: Record<string, string> = {}) {
  return app.handle(new Request(`http://test.local${LOAD_PATH}`, { method, headers }));
}

const originalSecret = process.env.JWT_SECRET;
beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
});
afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  mock.restore();
});

describe("POST /user/config/:user_id/:config_id/load", () => {
  it("loads what GET loads", async () => {
    const { service } = fakeService();
    const app = appWith(service);

    const get = await load(app, "GET", bearer(await token("user-a")));
    const post = await load(app, "POST", bearer(await token("user-a")));

    expect(get.status).toBe(200);
    expect(post.status).toBe(200);
    expect(await post.json()).toEqual(await get.json());
  });

  it("asks the data layer for the config inside the caller's tenant", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);

    await load(app, "POST", bearer(await token("user-a")));

    expect(calls.find((call) => call.method === "getTenantConfigFor")?.args).toEqual([
      TENANT_A,
      "config-a",
    ]);
  });

  it("🔒 CRITICAL: refuses a config that belongs to another tenant", async () => {
    const { service, calls } = fakeService([
      { tenantId: TENANT_A, configId: "config-a" },
      { tenantId: TENANT_B, configId: "config-b" },
    ]);
    const app = appWith(service);

    // A member of tenant A asks for tenant B's config. The tenant the caller
    // resolved to is the only tenant asked about, so the foreign config is
    // not merely refused — it is never read.
    const res = await app.handle(
      new Request("http://test.local/user/config/user-a/config-b/load", {
        method: "POST",
        headers: bearer(await token("user-a")),
      }),
    );

    expect(calls.find((call) => call.method === "getTenantConfigFor")?.args).toEqual([
      TENANT_A,
      "config-b",
    ]);
    expect(calls.every((call) => !call.args.includes(TENANT_B))).toBe(true);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("Config not found");
  });

  it("refuses a member who names another user", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);

    const res = await app.handle(
      new Request("http://test.local/user/config/user-b/config-b/load", {
        method: "POST",
        headers: bearer(await token("user-a")),
      }),
    );

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    expect(calls.some((call) => call.method === "getTenantConfigFor")).toBe(false);
  });

  it("refuses a guest who names an account", async () => {
    const { service, calls } = fakeService();
    const app = appWith(service);

    const res = await load(app, "POST");

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    expect(calls.some((call) => call.method === "getTenantConfigFor")).toBe(false);
  });

  it("serves a guest the showcase tenant's config", async () => {
    const { service, calls } = fakeService([{ tenantId: SHOWCASE, configId: "config-a" }]);
    const app = appWith(service);

    const res = await app.handle(
      new Request("http://test.local/user/config/guest-fingerprint/config-a/load", {
        method: "POST",
      }),
    );

    expect(res.status).toBe(200);
    expect(calls.find((call) => call.method === "getTenantConfigFor")?.args).toEqual([
      SHOWCASE,
      "config-a",
    ]);
  });

  it("lets an OWNER load another tenant's config", async () => {
    const { service, calls } = fakeService([{ tenantId: TENANT_B, configId: "config-b" }]);
    const app = appWith(service);

    const res = await app.handle(
      new Request("http://test.local/user/config/user-b/config-b/load", {
        method: "POST",
        headers: bearer(await token("owner", "OWNER")),
      }),
    );

    expect(res.status).toBe(200);
    expect(calls.find((call) => call.method === "getTenantConfigFor")?.args).toEqual([
      TENANT_B,
      "config-b",
    ]);
  });

  it("answers 404 for a config that does not exist", async () => {
    const { service } = fakeService([]);
    const app = appWith(service);

    const res = await load(app, "POST", bearer(await token("user-a")));

    expect(res.status).toBe(404);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toBe("Config not found");
  });
});

describe("GET /user/config/:user_id/:config_id/load", () => {
  it("is scoped the same way the POST is", async () => {
    const { service, calls } = fakeService([{ tenantId: TENANT_B, configId: "config-b" }]);
    const app = appWith(service);

    const res = await load(app, "GET", bearer(await token("user-a")));

    expect(res.status).toBe(404);
    expect(calls.find((call) => call.method === "getTenantConfigFor")?.args).toEqual([
      TENANT_A,
      "config-a",
    ]);
  });

  it("refuses a guest who names an account", async () => {
    const { service } = fakeService();
    const app = appWith(service);

    const res = await load(app, "GET");

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
  });
});
