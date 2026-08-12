/**
 * settings-routes.test.ts — the settings restructure's routes, through HTTP.
 *
 * The personal tier, the tenant plan, the system overview, the collection-access
 * matrix and the evaluation summary all decide who may read or write what. These
 * run the real factories and the real `resolveCallerScope` on a plain Elysia app
 * with a mocked prisma and an injected service double, so what is under test is
 * exactly the authorization boundary the restructure introduced:
 *   - a caller touches only their own settings (an OWNER may act for another);
 *   - the admin tier is refused to members and guests;
 *   - the owner tier is refused to everyone but an OWNER;
 *   - a grant may only name accounts of the caller's own tenant.
 *
 * The role is read from the mocked user ROW, never the token claim — a token
 * that says OWNER for a MEMBER row must still be refused.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
import type { FeedbackRoutesDeps } from "../../src/presentation/routes/feedback";

const SECRET = "settings-routes-secret-at-least-32-chars";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

interface Row {
  id: string;
  email: string;
  role: string;
  status: string;
  tenantId: string | null;
  name: string | null;
  avatarUrl: string | null;
  preferencesJson: string | null;
}

const seed = (): Row[] => [
  {
    id: "user-a",
    email: "a@example.test",
    role: "MEMBER",
    status: "APPROVED",
    tenantId: TENANT_A,
    name: "Ada",
    avatarUrl: null,
    preferencesJson: null,
  },
  {
    id: "user-b",
    email: "b@example.test",
    role: "MEMBER",
    status: "APPROVED",
    tenantId: TENANT_B,
    name: "Bob",
    avatarUrl: null,
    preferencesJson: null,
  },
  {
    id: "admin-a",
    email: "admin@example.test",
    role: "ADMIN",
    status: "APPROVED",
    tenantId: TENANT_A,
    name: "Admin",
    avatarUrl: null,
    preferencesJson: null,
  },
  {
    id: "owner",
    email: "owner@example.test",
    role: "OWNER",
    status: "APPROVED",
    tenantId: null,
    name: "Owner",
    avatarUrl: null,
    preferencesJson: null,
  },
  {
    id: "pending",
    email: "pending@example.test",
    role: "MEMBER",
    status: "PENDING",
    tenantId: TENANT_A,
    name: "Pending",
    avatarUrl: null,
    preferencesJson: null,
  },
];

let USERS: Row[] = seed();
let GRANTS: Array<{ tenantId: string; collectionName: string; userId: string }> = [];

const findUser = (id: string) => USERS.find((u) => u.id === id) ?? null;

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => findUser(where.id),
      findMany: async ({ where }: { where: { tenantId: string } }) =>
        USERS.filter((u) => u.tenantId === where.tenantId),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const row = findUser(where.id);
        if (!row) throw new Error("not found");
        Object.assign(row, data);
        return row;
      },
    },
    collectionAccess: {
      findMany: async ({ where }: { where: { tenantId: string } }) =>
        GRANTS.filter((g) => g.tenantId === where.tenantId),
      deleteMany: async ({ where }: { where: { tenantId: string; collectionName: string } }) => {
        GRANTS = GRANTS.filter(
          (g) => !(g.tenantId === where.tenantId && g.collectionName === where.collectionName),
        );
        return { count: 0 };
      },
      createMany: async ({
        data,
      }: {
        data: Array<{ tenantId: string; collectionName: string; userId: string }>;
      }) => {
        GRANTS.push(...data);
        return { count: data.length };
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        collectionAccess: {
          deleteMany: async (args: { where: { tenantId: string; collectionName: string } }) => {
            GRANTS = GRANTS.filter(
              (g) =>
                !(
                  g.tenantId === args.where.tenantId &&
                  g.collectionName === args.where.collectionName
                ),
            );
            return { count: 0 };
          },
          createMany: async (args: {
            data: Array<{ tenantId: string; collectionName: string; userId: string }>;
          }) => {
            GRANTS.push(...args.data);
            return { count: args.data.length };
          },
        },
      };
      return fn(tx);
    },
  },
}));

function fakeService() {
  const collections = [
    { name: "Invoices", weaviate_collection_name: "Invoices", record_count: 1, status: "active" },
  ];
  return {
    resolveTenantForUser: async (id: string) => findUser(id)?.tenantId ?? null,
    getShowcaseTenantId: async () => SHOWCASE,
    getTenantCollections: async (tenantId: string) => (tenantId === TENANT_A ? collections : []),
    getFeedbackMetadataByTenant: async (tenantId: string) => ({
      total_feedback: 3,
      feedback_by_value: { positive: 2, negative: 1, superpositive: 0 },
      feedback_by_date: {},
      tenantId,
    }),
  };
}

async function token(userId: string, role = "MEMBER") {
  return new SignJWT({ userId, email: `${userId}@example.test`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

type Factory = (app: DecoratedApp, service: WeaviateService) => unknown;
let settingsRoutes: Factory;
let accessRoutes: Factory;
let feedbackRoutes: (
  app: DecoratedApp,
  service: WeaviateService,
  deps: FeedbackRoutesDeps,
) => unknown;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  settingsRoutes = (await import("../../src/presentation/routes/settings"))
    .createSettingsRoutes as Factory;
  accessRoutes = (await import("../../src/presentation/routes/collection-access"))
    .createCollectionAccessRoutes as Factory;
  feedbackRoutes = (await import("../../src/presentation/routes/feedback")).default;
});

const originalSecret = process.env.JWT_SECRET;
afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  mock.restore();
});

beforeEach(() => {
  USERS = seed();
  GRANTS = [];
  process.env.JWT_SECRET = SECRET;
});

function appWith(factory: Factory, service: unknown) {
  const app = createBase(SECRET);
  factory(app, service as WeaviateService);
  return app;
}

const get = (app: DecoratedApp, path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://test.local${path}`, { method: "GET", headers }));

const send = (
  app: DecoratedApp,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

describe("GET /settings/user/:userId", () => {
  it("serves a member their own profile", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/user/user-a", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: { name: string; digestFrequency: string } };
    expect(body.settings.name).toBe("Ada");
    expect(body.settings.digestFrequency).toBe("weekly");
  });

  it("gives a guest read-only defaults, not an error", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/user/guest-fingerprint");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: { name: string | null } };
    expect(body.settings.name).toBeNull();
  });

  it("🔒 refuses a guest who names a real account", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/user/user-a");
    expect(res.status).toBe(403);
  });

  it("🔒 refuses a member naming another user", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/user/user-b", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("lets an OWNER read another account", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/user/user-a", bearer(await token("owner")));
    expect(res.status).toBe(200);
  });

  it("🔒 trusts the row, not the token's role claim", async () => {
    const app = appWith(settingsRoutes, fakeService());
    // user-a is a MEMBER row; a token claiming OWNER must not widen its scope.
    const res = await get(app, "/settings/user/user-b", bearer(await token("user-a", "OWNER")));
    expect(res.status).toBe(403);
  });
});

describe("PATCH /settings/user/:userId", () => {
  it("persists a name and preference change", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await send(
      app,
      "PATCH",
      "/settings/user/user-a",
      { name: "Ada L.", digestFrequency: "daily" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: { name: string; digestFrequency: string } };
    expect(body.settings.name).toBe("Ada L.");
    expect(body.settings.digestFrequency).toBe("daily");
    expect(findUser("user-a")?.name).toBe("Ada L.");
  });

  it("🔒 refuses a write by an unapproved account", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await send(
      app,
      "PATCH",
      "/settings/user/pending",
      { name: "X" },
      bearer(await token("pending")),
    );
    expect(res.status).toBe(403);
  });
});

describe("GET /settings/admin/:tenantId", () => {
  it("serves a tenant admin their own plan", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, `/settings/admin/${TENANT_A}`, bearer(await token("admin-a")));
    expect(res.status).toBe(200);
  });

  it("🔒 refuses a member", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, `/settings/admin/${TENANT_A}`, bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("🔒 refuses a guest", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, `/settings/admin/${TENANT_A}`);
    expect(res.status).toBe(403);
  });

  it("🔒 refuses an admin naming another tenant", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, `/settings/admin/${TENANT_B}`, bearer(await token("admin-a")));
    expect(res.status).toBe(403);
  });
});

describe("GET /settings/owner", () => {
  it("serves an OWNER the system overview", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/owner", bearer(await token("owner")));
    expect(res.status).toBe(200);
  });

  it("🔒 refuses an ADMIN", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/owner", bearer(await token("admin-a")));
    expect(res.status).toBe(403);
  });

  it("🔒 refuses a member", async () => {
    const app = appWith(settingsRoutes, fakeService());
    const res = await get(app, "/settings/owner", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });
});

describe("collection access matrix", () => {
  it("🔒 refuses a member listing tenant users", async () => {
    const app = appWith(accessRoutes, fakeService());
    const res = await get(app, "/admin/tenant/users", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("serves an admin the tenant users", async () => {
    const app = appWith(accessRoutes, fakeService());
    const res = await get(app, "/admin/tenant/users", bearer(await token("admin-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { users: Array<{ id: string }> };
    expect(body.users.map((u) => u.id)).toContain("user-a");
  });

  it("replaces a collection's allow-list", async () => {
    const app = appWith(accessRoutes, fakeService());
    const res = await send(
      app,
      "PUT",
      "/admin/collections/Invoices/access",
      { userIds: ["user-a"] },
      bearer(await token("admin-a")),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { restricted: boolean; allowedUserIds: string[] };
    expect(body.restricted).toBe(true);
    expect(body.allowedUserIds).toEqual(["user-a"]);
    expect(GRANTS).toEqual([{ tenantId: TENANT_A, collectionName: "Invoices", userId: "user-a" }]);
  });

  it("🔒 rejects a grant naming a foreign-tenant account", async () => {
    const app = appWith(accessRoutes, fakeService());
    const res = await send(
      app,
      "PUT",
      "/admin/collections/Invoices/access",
      { userIds: ["user-b"] },
      bearer(await token("admin-a")),
    );
    expect(res.status).toBe(400);
    expect(GRANTS).toEqual([]);
  });

  it("returns 404 for a collection not in the tenant", async () => {
    const app = appWith(accessRoutes, fakeService());
    const res = await send(
      app,
      "PUT",
      "/admin/collections/Nope/access",
      { userIds: [] },
      bearer(await token("admin-a")),
    );
    expect(res.status).toBe(404);
  });

  it("🔒 refuses a member writing grants", async () => {
    const app = appWith(accessRoutes, fakeService());
    const res = await send(
      app,
      "PUT",
      "/admin/collections/Invoices/access",
      { userIds: ["user-a"] },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
  });
});

describe("GET /admin/feedback/summary", () => {
  function feedbackApp(service: unknown) {
    const app = createBase(SECRET);
    feedbackRoutes(app, service as WeaviateService, {
      runTurn: async () => ({ completed: false, answer: "" }),
    });
    return app;
  }

  it("serves an admin the tenant summary", async () => {
    const app = feedbackApp(fakeService());
    const res = await get(app, "/admin/feedback/summary", bearer(await token("admin-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total_feedback: number };
    expect(body.total_feedback).toBe(3);
  });

  it("🔒 refuses a member", async () => {
    const app = feedbackApp(fakeService());
    const res = await get(app, "/admin/feedback/summary", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("🔒 refuses a guest", async () => {
    const app = feedbackApp(fakeService());
    const res = await get(app, "/admin/feedback/summary");
    expect(res.status).toBe(403);
  });
});
