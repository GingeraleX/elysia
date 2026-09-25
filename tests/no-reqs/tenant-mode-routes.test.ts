/**
 * The mode endpoints answer per tenant, not per process.
 *
 * `GET /mode-status` and `POST /toggle-mode` used to read and flip one
 * machine-global `RuntimeState.processingMode`. They now resolve the caller's
 * tenant and read/write that tenant's stored PROCESSING_MODE: a guest reads cloud
 * and cannot switch, an approved member reads and switches their own tenancy, and
 * an OWNER naming `?user_id` reads and switches that tenant. The cloud/local
 * metadata stays deployment-wide — it describes the shared stack.
 *
 * The real resolver is wired (the prisma row is the authority, as in
 * `user-config-runtime-guard.test.ts`): the subject is the route's scoping and its
 * effect on the config and the runtime, so a pre-resolved scope double would
 * prove nothing. The data layer is a recording double — the question is which
 * tenant the route touches, not how Weaviate answers.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import { createApiRuntimeRoutes } from "../../src/presentation/routes/api/runtime-control";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import type { RuntimeControlPort } from "../../src/presentation/routes/api/runtime-control-port";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { ProcessingMode } from "../../src/domain/inference/model-catalog/modes";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
import { defined } from "../support/narrow";

const SECRET = "tenant-mode-routes-secret-at-least-32";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

const USERS = [
  { id: "user-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  { id: "user-b", role: "MEMBER", status: "APPROVED", tenantId: TENANT_B },
  { id: "owner", role: "OWNER", status: "APPROVED", tenantId: TENANT_A },
];

// The scope guard reads the user row; the role/status/tenant come from here, not
// from the token's claims.
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        USERS.find((user) => user.id === where.id) ?? null,
    },
  },
}));

interface Row {
  tenantId: string;
  configId: string;
  mode: ProcessingMode;
  /** The tenant's own answer on the sidebar switch; absent means shown. */
  showModeSwitch?: boolean;
}

const ROWS: Row[] = [
  { tenantId: TENANT_A, configId: "config-a", mode: "local" },
  { tenantId: TENANT_B, configId: "config-b", mode: "cloud", showModeSwitch: false },
];

function fakeService(rows: Row[] = ROWS) {
  const saves: Record<string, unknown>[] = [];
  const service = {
    getUserTenants: async (userId: string) => {
      const tenantId = USERS.find((user) => user.id === userId)?.tenantId;
      return tenantId ? [{ tenant_id: tenantId }] : [];
    },
    getShowcaseTenantId: async (): Promise<string | null> => SHOWCASE,
    getTenantConfigs: async (tenantId: string) =>
      rows
        .filter((row) => row.tenantId === tenantId)
        .map((row) => ({ uuid: row.configId, is_default: true })),
    getTenantConfigFor: async (tenantId: string, configId: string) => {
      const row = rows.find((r) => r.tenantId === tenantId && r.configId === configId);
      if (!row) return null;
      return {
        backend: defaultBackendConfig(row.configId, {
          settings: {
            ...defaultBackendConfig(row.configId).settings,
            PROCESSING_MODE: row.mode,
            ...(row.showModeSwitch === undefined ? {} : { SHOW_MODE_SWITCH: row.showModeSwitch }),
          },
        }),
        frontend: defaultFrontendConfig(),
        weaviate_id: `weaviate-${row.configId}`,
      };
    },
    saveTenantConfig: async (doc: Record<string, unknown>) => {
      saves.push(doc);
    },
  };
  return { service: service as unknown as WeaviateService, saves };
}

// The mode endpoints never reach the control port; an inert double keeps the
// supervisor out of the graph entirely.
const control: RuntimeControlPort = {
  ingestionActive: () => false,
  probeSsh: async () => ({ reachable: true, error: null }),
  spawnStackRestart: () => ({ spawned: false, sshMode: false }),
  spawnSlotSwap: () => ({ spawned: false, sshMode: false }),
  applyModelConfig: async () => [],
};

function appWith(service: WeaviateService, runtime: RuntimeState): DecoratedApp {
  const app = createBase(SECRET, true);
  createApiRuntimeRoutes(app, runtime, control, service);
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

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://test.local${path}`, { headers });

const jsonPost = (path: string, headers: Record<string, string>, body: unknown) =>
  new Request(`http://test.local${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

// A fresh RuntimeState reads PROCESSING_MODE and env.local at construction; clear
// them so every test starts from the known default (cloud) with no local script.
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

describe("GET /api/custom/mode-status is per tenant", () => {
  it("a guest reads cloud, whatever the showcase stores", async () => {
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(get("/api/custom/mode-status"));

    expect(res.status).toBe(200);
    expect((await res.json()).mode).toBe("cloud");
  });

  it("an approved member reads their own tenant's stored mode", async () => {
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());

    const a = await app.handle(get("/api/custom/mode-status", bearer(await token("user-a"))));
    const b = await app.handle(get("/api/custom/mode-status", bearer(await token("user-b"))));

    expect((await a.json()).mode).toBe("local");
    expect((await b.json()).mode).toBe("cloud");
  });

  it("an OWNER naming ?user_id reads that tenant's mode", async () => {
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());
    const auth = bearer(await token("owner", "OWNER"));

    const b = await app.handle(get("/api/custom/mode-status?user_id=user-b", auth));
    const a = await app.handle(get("/api/custom/mode-status?user_id=user-a", auth));

    expect((await b.json()).mode).toBe("cloud");
    expect((await a.json()).mode).toBe("local");
  });

  it("a member naming another user is refused", async () => {
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(
      get("/api/custom/mode-status?user_id=user-b", bearer(await token("user-a"))),
    );

    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("tenant_mismatch");
  });

  it("falls back to the deployment mode when the tenant stores none", async () => {
    const { service } = fakeService([]);
    const runtime = new RuntimeState();
    runtime.setProcessingMode("local");
    const app = appWith(service, runtime);

    const res = await app.handle(get("/api/custom/mode-status", bearer(await token("user-a"))));

    expect(res.status).toBe(200);
    expect((await res.json()).mode).toBe("local");
  });

  it("reports the tenant's own answer on the sidebar switch", async () => {
    // The switch belongs to the tenant, so the endpoint that reports the mode
    // reports the switch beside it: a tenant that turned it off must be told
    // so by every reader of its tenancy, not only by the one who set it.
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());

    const off = await app.handle(get("/api/custom/mode-status", bearer(await token("user-b"))));
    const on = await app.handle(get("/api/custom/mode-status", bearer(await token("user-a"))));

    expect((await off.json()).show_mode_switch).toBe(false);
    expect((await on.json()).show_mode_switch).toBe(true);
  });

  it("reports the switch as shown for a guest and for a tenant that saved none", async () => {
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());

    const guest = await app.handle(get("/api/custom/mode-status"));
    const member = await app.handle(get("/api/custom/mode-status", bearer(await token("user-a"))));

    expect((await guest.json()).show_mode_switch).toBe(true);
    expect((await member.json()).show_mode_switch).toBe(true);
  });
});

describe("POST /api/custom/toggle-mode is per tenant", () => {
  it("a guest cannot switch the mode", async () => {
    const { service, saves } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(jsonPost("/api/custom/toggle-mode", {}, { mode: "local" }));

    expect(res.status).toBe(401);
    expect(saves).toEqual([]);
  });

  it("rejects an invalid mode before scoping, with the endpoint's own body", async () => {
    const { service } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(jsonPost("/api/custom/toggle-mode", {}, { mode: "quantum" }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('"cloud"');
    expect(body.error).toContain('"local"');
  });

  it("a member switches their own tenant and persists the mode", async () => {
    const { service, saves } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(
      jsonPost("/api/custom/toggle-mode", bearer(await token("user-a")), { mode: "cloud" }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.mode).toBe("cloud");
    expect(saves).toHaveLength(1);
    expect(defined(saves[0])).toMatchObject({
      id: "config-a",
      tenant_id: TENANT_A,
      user_id: "user-a",
      is_default: true,
      settings: { PROCESSING_MODE: "cloud" },
    });
  });

  it("a member naming another user is refused and writes nothing", async () => {
    const { service, saves } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(
      jsonPost("/api/custom/toggle-mode?user_id=user-b", bearer(await token("user-a")), {
        mode: "local",
      }),
    );

    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("tenant_mismatch");
    expect(saves).toEqual([]);
  });

  it("an OWNER naming ?user_id switches that tenant", async () => {
    const { service, saves } = fakeService();
    const app = appWith(service, new RuntimeState());

    const res = await app.handle(
      jsonPost("/api/custom/toggle-mode?user_id=user-b", bearer(await token("owner", "OWNER")), {
        mode: "local",
      }),
    );

    expect(res.status).toBe(200);
    expect((await res.json()).mode).toBe("local");
    expect(defined(saves[0])).toMatchObject({ id: "config-b", tenant_id: TENANT_B });
  });

  it("does not touch the machine-global processing mode", async () => {
    const { service } = fakeService();
    const runtime = new RuntimeState();
    runtime.setProcessingMode("local");
    const app = appWith(service, runtime);

    const res = await app.handle(
      jsonPost("/api/custom/toggle-mode", bearer(await token("user-a")), { mode: "cloud" }),
    );

    expect(res.status).toBe(200);
    // The switch belongs to the tenant; the shared stack's mode is unchanged.
    expect(runtime.processingMode).toBe("local");
  });

  it("one tenant's switch never writes another tenant's config", async () => {
    const { service, saves } = fakeService();
    const app = appWith(service, new RuntimeState());

    await app.handle(
      jsonPost("/api/custom/toggle-mode", bearer(await token("user-a")), { mode: "cloud" }),
    );

    expect(saves.length).toBeGreaterThan(0);
    expect(saves.every((doc) => doc.tenant_id === TENANT_A)).toBe(true);
  });
});
