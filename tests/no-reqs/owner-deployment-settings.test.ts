/**
 * owner-deployment-settings.test.ts — the owner's deployment panel, through HTTP.
 *
 * The route used to answer with hardcoded literals and echo whatever was posted
 * to it, so the panel looked writable and changed nothing. These run the real
 * factory and the real `resolveOwnerScope` against an injected store, and assert
 * the two things that make it real: a write reaches the store *and* the logger's
 * policy, and a read reports the policy the process is actually running at.
 *
 * The authorization boundary is re-checked here rather than trusted: this route
 * now writes process-wide behaviour, so a tenant ADMIN reaching it would change
 * every tenant's logging.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
import {
  LOG_LEVELS,
  peekLoggingPolicy,
  peekTenantLoggingPolicy,
  setLoggingPolicy,
  setTenantLoggingPolicy,
} from "../../src/shared/pipeline-logger";
import type { LoggingPolicy } from "../../src/shared/pipeline-logger";
import type { DeploymentSettingsStore } from "../../src/infrastructure/persistence/repositories/deployment-settings-repository";
import { APP_VERSION } from "../../src/domain/app-version";

const SECRET = "owner-deployment-secret-at-least-32-chars";
const TENANT_A = "tenant-a";

interface Row {
  id: string;
  role: string;
  status: string;
  tenantId: string | null;
}

const USERS: Row[] = [
  { id: "user-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  { id: "admin-a", role: "ADMIN", status: "APPROVED", tenantId: TENANT_A },
  { id: "owner", role: "OWNER", status: "APPROVED", tenantId: null },
];

const findUser = (id: string) => USERS.find((u) => u.id === id) ?? null;

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => findUser(where.id),
    },
  },
}));

/**
 * The store double: records every write, holds one policy.
 *
 * Its merge base is the policy in force, which is what the real store's
 * `row ?? environment` amounts to — a deployment with no row is running at its
 * environment's policy, and that is what an unedited field must keep.
 */
let saved: LoggingPolicy | null = null;
let writes: Array<Partial<LoggingPolicy>> = [];
let targets: Array<string | undefined> = [];

const storeDouble: DeploymentSettingsStore = {
  read: async () => saved,
  write: async (patch, tenantId) => {
    writes.push(patch);
    targets.push(tenantId);
    const base = saved ?? peekLoggingPolicy();
    saved = {
      loggingLevel: patch.loggingLevel ?? base.loggingLevel,
      enableDetailedLogging: patch.enableDetailedLogging ?? base.enableDetailedLogging,
    };
    return saved;
  },
};

type Factory = (
  app: DecoratedApp,
  service: WeaviateService,
  store?: DeploymentSettingsStore,
) => unknown;

let settingsRoutes: Factory;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  settingsRoutes = (await import("../../src/presentation/routes/settings"))
    .createSettingsRoutes as Factory;
});

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  saved = null;
  writes = [];
  targets = [];
  setLoggingPolicy({ loggingLevel: "info", enableDetailedLogging: false });
});

afterEach(() => {
  setLoggingPolicy({ loggingLevel: "info", enableDetailedLogging: false });
  mock.restore();
});

function fakeService() {
  return {
    resolveTenantForUser: async (id: string) => findUser(id)?.tenantId ?? null,
    getShowcaseTenantId: async () => "tenant-showcase",
  };
}

function app() {
  const base = createBase(SECRET);
  settingsRoutes(base, fakeService() as unknown as WeaviateService, storeDouble);
  return base;
}

async function token(userId: string, role = "MEMBER") {
  return new SignJWT({ userId, email: `${userId}@example.test`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

const get = (headers: Record<string, string> = {}) =>
  app().handle(new Request("http://test.local/settings/owner", { method: "GET", headers }));

const patch = (body: unknown, headers: Record<string, string> = {}) =>
  app().handle(
    new Request("http://test.local/settings/owner", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

interface Body {
  success: boolean;
  settings: LoggingPolicy & { systemVersion: string; environment: string };
}

describe("GET /settings/owner", () => {
  it("reports the policy the process is running at, not a literal", async () => {
    setLoggingPolicy({ loggingLevel: "warn", enableDetailedLogging: true });
    const res = await get(bearer(await token("owner", "OWNER")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.settings.loggingLevel).toBe("warn");
    expect(body.settings.enableDetailedLogging).toBe(true);
  });

  it("names the build it is actually running", async () => {
    const res = await get(bearer(await token("owner", "OWNER")));
    const body = (await res.json()) as Body;
    expect(body.settings.systemVersion).toBe(APP_VERSION);
    expect(body.settings.environment).toBe(process.env.NODE_ENV ?? "development");
  });

  it("carries no field the deployment does not honour", async () => {
    // The stub offered twenty of them — maxTenants, alertEmail, autoUpdate —
    // and enforced none. A writable field with nothing behind it is the defect
    // this route was rewritten to remove.
    const res = await get(bearer(await token("owner", "OWNER")));
    const body = (await res.json()) as Body;
    expect(Object.keys(body.settings).sort()).toEqual([
      "enableDetailedLogging",
      "environment",
      "loggingLevel",
      "systemVersion",
    ]);
  });

  it("🔒 refuses an ADMIN, who owns a tenant and not the deployment", async () => {
    expect((await get(bearer(await token("admin-a", "ADMIN")))).status).toBe(403);
  });

  it("🔒 refuses a member", async () => {
    expect((await get(bearer(await token("user-a")))).status).toBe(403);
  });

  it("🔒 refuses an unauthenticated caller", async () => {
    expect((await get()).status).toBe(403);
  });
});

describe("PATCH /settings/owner", () => {
  it("persists the level and applies it to the running process", async () => {
    const res = await patch({ loggingLevel: "error" }, bearer(await token("owner", "OWNER")));
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ loggingLevel: "error" }]);
    expect(peekLoggingPolicy().loggingLevel).toBe("error");
    const body = (await res.json()) as Body;
    expect(body.settings.loggingLevel).toBe("error");
  });

  it("persists the detail toggle and applies it too", async () => {
    const res = await patch({ enableDetailedLogging: true }, bearer(await token("owner", "OWNER")));
    expect(res.status).toBe(200);
    expect(peekLoggingPolicy().enableDetailedLogging).toBe(true);
  });

  it("leaves the other field alone on a partial write", async () => {
    setLoggingPolicy({ loggingLevel: "debug", enableDetailedLogging: true });
    await patch({ loggingLevel: "warn" }, bearer(await token("owner", "OWNER")));
    expect(peekLoggingPolicy()).toEqual({ loggingLevel: "warn", enableDetailedLogging: true });
  });

  it("accepts every level the panel offers", async () => {
    // Iterates the logger's own list, so the route's written-out union and the
    // policy it feeds cannot drift apart unnoticed.
    for (const level of LOG_LEVELS) {
      const res = await patch({ loggingLevel: level }, bearer(await token("owner", "OWNER")));
      expect(res.status).toBe(200);
      expect(peekLoggingPolicy().loggingLevel).toBe(level);
    }
  });

  it("refuses a level outside the union without writing anything", async () => {
    const res = await patch({ loggingLevel: "loud" }, bearer(await token("owner", "OWNER")));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(writes).toEqual([]);
    expect(peekLoggingPolicy().loggingLevel).toBe("info");
  });

  it("refuses a non-boolean detail toggle without writing anything", async () => {
    const res = await patch(
      { enableDetailedLogging: "yes" },
      bearer(await token("owner", "OWNER")),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(writes).toEqual([]);
  });

  it("carries no field the deployment does not honour into the store", async () => {
    // Elysia strips what the schema does not declare, which is the behaviour
    // every route here has. What must hold is that a retired field cannot reach
    // the row or change the process — not that the request is refused.
    await patch({ maxTenants: 5, loggingLevel: "warn" }, bearer(await token("owner", "OWNER")));
    expect(writes).toEqual([{ loggingLevel: "warn" }]);
    expect(saved).toEqual({ loggingLevel: "warn", enableDetailedLogging: false });
  });

  it("🔒 refuses an ADMIN before reaching the store", async () => {
    const res = await patch({ loggingLevel: "error" }, bearer(await token("admin-a", "ADMIN")));
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
    expect(peekLoggingPolicy().loggingLevel).toBe("info");
  });

  it("🔒 refuses a member before reaching the store", async () => {
    const res = await patch({ loggingLevel: "error" }, bearer(await token("user-a")));
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("🔒 refuses an unauthenticated caller before reaching the store", async () => {
    const res = await patch({ loggingLevel: "error" });
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("reports a store failure rather than claiming a save it did not make", async () => {
    const base = createBase(SECRET);
    settingsRoutes(base, fakeService() as unknown as WeaviateService, {
      read: async () => null,
      write: async () => {
        throw new Error("database is down");
      },
    });
    const res = await base.handle(
      new Request("http://test.local/settings/owner", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...bearer(await token("owner", "OWNER")),
        },
        body: JSON.stringify({ loggingLevel: "error" }),
      }),
    );
    expect(res.status).toBe(500);
    expect(peekLoggingPolicy().loggingLevel).toBe("info");
  });
});

describe("targeting a tenant (?user_id=)", () => {
  function targetedService() {
    return {
      getUserTenants: async (id: string) => {
        const u = findUser(id);
        return u?.tenantId ? [{ tenant_id: u.tenantId }] : [];
      },
      getShowcaseTenantId: async () => "tenant-showcase",
    };
  }

  function targetedApp() {
    const base = createBase(SECRET);
    settingsRoutes(base, targetedService() as unknown as WeaviateService, storeDouble);
    return base;
  }

  const getTarget = (userId: string, headers: Record<string, string>) =>
    targetedApp().handle(
      new Request(`http://test.local/settings/owner?user_id=${userId}`, { method: "GET", headers }),
    );

  const patchTarget = (userId: string, body: unknown, headers: Record<string, string>) =>
    targetedApp().handle(
      new Request(`http://test.local/settings/owner?user_id=${userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );

  it("reads the named tenant's policy, not the deployment default", async () => {
    setLoggingPolicy({ loggingLevel: "debug" });
    setTenantLoggingPolicy(TENANT_A, { loggingLevel: "error", enableDetailedLogging: true });
    const res = await getTarget("user-a", bearer(await token("owner", "OWNER")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.settings.loggingLevel).toBe("error");
    expect(body.settings.enableDetailedLogging).toBe(true);
  });

  it("writes the named tenant's row and policy, leaving the default alone", async () => {
    setLoggingPolicy({ loggingLevel: "info" });
    const res = await patchTarget(
      "user-a",
      { loggingLevel: "warn" },
      bearer(await token("owner", "OWNER")),
    );
    expect(res.status).toBe(200);
    expect(targets).toEqual([TENANT_A]);
    expect(peekTenantLoggingPolicy(TENANT_A).loggingLevel).toBe("warn");
    expect(peekLoggingPolicy().loggingLevel).toBe("info");
  });

  it("🔒 refuses a non-owner naming another account", async () => {
    const res = await getTarget("user-a", bearer(await token("admin-a", "ADMIN")));
    expect(res.status).toBe(403);
  });
});
