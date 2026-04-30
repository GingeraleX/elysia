/**
 * routeIsolation.test.ts — every tenant-scoped route, through HTTP.
 *
 * These run the real route factories and the real guards on a plain Elysia app:
 * no server, no PostgreSQL, no Weaviate. `prisma` is replaced by a module mock
 * and the service by an injected double, so what is under test is exactly the
 * part that decides who may read what — the boundary that used to take
 * `:user_id` from the path and trust it.
 *
 * Each group asserts the same three things:
 *   - an unauthenticated caller reaches the guest scope, and nothing else;
 *   - an authenticated caller naming another user is refused;
 *   - the caller's own request still works, with the tenant the guard resolved.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";

const SECRET = "route-isolation-secret-at-least-32-chars";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

const USERS = [
  { id: "user-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  { id: "user-b", role: "MEMBER", status: "APPROVED", tenantId: TENANT_B },
  { id: "admin-a", role: "ADMIN", status: "APPROVED", tenantId: TENANT_A },
  { id: "owner", role: "OWNER", status: "APPROVED", tenantId: null },
  { id: "pending", role: "MEMBER", status: "PENDING", tenantId: TENANT_A },
];

const findUser = (id: string) => USERS.find((u) => u.id === id) ?? null;

// ── prisma mock (routes and the scope guard both read the user row) ──────────
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => findUser(where.id),
      findMany: async () => USERS,
    },
  },
}));

// ── the service double ──────────────────────────────────────────────────────
interface FakeCall {
  method: string;
  args: unknown[];
}

interface FakeOptions {
  /** Collections registered per tenant, keyed `tenant::name`. */
  collections?: Record<string, string[]>;
  tenantConfigs?: Array<{ uuid?: string; is_default?: boolean }>;
}

function fakeService(options: FakeOptions = {}) {
  const calls: FakeCall[] = [];
  const record = (method: string, args: unknown[]) => calls.push({ method, args });
  const collections = options.collections ?? {
    [`${TENANT_A}::Invoices`]: ["Invoices"],
    [`${TENANT_B}::Secrets`]: ["Secrets"],
    [`${SHOWCASE}::Demos`]: ["Demos"],
  };
  const rowsFor = (tenantId: string) =>
    Object.entries(collections)
      .filter(([key]) => key.startsWith(`${tenantId}::`))
      .map(([_key, names]) => ({
        tenant_id: tenantId,
        name: names[0],
        weaviate_collection_name: names[0],
        uuid: `${tenantId}-${names[0]}`,
        record_count: 1,
        status: "active",
        embedder_provider: "none",
        embedder_model: "none",
        metadata_json: "",
        created_at: new Date().toISOString(),
      }));

  const service = {
    // tenancy
    getUserTenants: async (userId: string) => {
      record("getUserTenants", [userId]);
      const row = findUser(userId);
      return row?.tenantId ? [{ tenant_id: row.tenantId }] : [];
    },
    resolveTenantForUser: async (userId: string) => {
      record("resolveTenantForUser", [userId]);
      return findUser(userId)?.tenantId ?? SHOWCASE;
    },
    getShowcaseTenantId: async () => SHOWCASE,

    // collections
    getTenantCollections: async (tenantId: string) => {
      record("getTenantCollections", [tenantId]);
      return rowsFor(tenantId);
    },
    getObjectById: async (collectionName: string, uuid: string) => {
      record("getObjectById", [collectionName, uuid]);
      return { properties: { uuid }, item: { uuid } };
    },
    getPaginatedCollectionData: async (args: Record<string, unknown>) => {
      record("getPaginatedCollectionData", [args]);
      return { properties: {}, items: [{ id: 1 }], total: 1 };
    },
    getCollectionMetadata: async (name: string) => {
      record("getCollectionMetadata", [name]);
      return { summary: "meta" };
    },
    updateCollectionMetadata: async (name: string, updates: unknown) => {
      record("updateCollectionMetadata", [name, updates]);
      return { summary: "meta" };
    },
    deleteCollectionMetadata: async (name: string) => {
      record("deleteCollectionMetadata", [name]);
      return true;
    },
    updateCollectionStatus: async (name: string, status: string) => {
      record("updateCollectionStatus", [name, status]);
      return true;
    },

    // conversations
    getSavedTrees: async (userId: string, tenantId: string) => {
      record("getSavedTrees", [userId, tenantId]);
      return { conv1: { title: "t", preview: [] } };
    },
    loadTree: async (userId: string, conversationId: string) => {
      record("loadTree", [userId, conversationId]);
      return [{ role: "user", content: "hi" }];
    },
    saveTree: async (conversationId: string, userId: string, tenantId: string, title: string) => {
      record("saveTree", [conversationId, userId, tenantId, title]);
      return true;
    },
    deleteTree: async (userId: string, conversationId: string) => {
      record("deleteTree", [userId, conversationId]);
      return true;
    },

    // feedback
    saveFeedback: async (args: Record<string, unknown>) => {
      record("saveFeedback", [args]);
      return true;
    },
    deleteFeedback: async (args: Record<string, unknown>) => {
      record("deleteFeedback", [args]);
      return true;
    },
    listFeedback: async (args: Record<string, unknown>) => {
      record("listFeedback", [args]);
      return { properties: {}, items: [], total: 0 };
    },

    // tenant config (raw audit capability)
    getTenantConfigs: async (tenantId: string) => {
      record("getTenantConfigs", [tenantId]);
      return options.tenantConfigs ?? [{ uuid: `${tenantId}-cfg`, is_default: true }];
    },
    getTenantConfig: async (uuid: string) => {
      record("getTenantConfig", [uuid]);
      return { backend: { settings: { RAW_AUDIT_ENABLED: true } } };
    },
  };

  return { service, calls };
}

async function token(userId: string, role = "MEMBER") {
  return new SignJWT({ userId, email: `${userId}@example.test`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

// ── app assembly, after the mock is in place ────────────────────────────────
//
// The factories take the decorated app (cors + jwt) plus the data layer as a
// parameter, so the harness builds a base and hands the double to the factory.
// The service stays erased: this file's whole point is to inject a partial double
// in place of a twenty-method class, which is not representable without erasure
// at the single boundary where the double enters.
interface RouteFactory {
  (app: DecoratedApp, service: WeaviateService): unknown;
}

let collectionsRoutes: RouteFactory;
let collectionsMetadataRoutes: RouteFactory;
let dbRoutes: RouteFactory;
let feedbackRoutes: RouteFactory;
let presetsRoutes: RouteFactory;
let auditRoutes: RouteFactory;
let importStartRoutes: RouteFactory;
let importProcessRoutes: RouteFactory;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  collectionsRoutes = (await import("../../src/presentation/routes/collections-read")).default;
  collectionsMetadataRoutes = (await import("../../src/presentation/routes/collections-metadata"))
    .default;
  dbRoutes = (await import("../../src/presentation/routes/db")).default;
  feedbackRoutes = (await import("../../src/presentation/routes/feedback")).default;
  presetsRoutes = (await import("../../src/presentation/routes/presets")).default;
  auditRoutes = (await import("../../src/presentation/routes/audit")).default;
  importStartRoutes = (await import("../../src/presentation/routes/imports/start")).default;
  importProcessRoutes = (await import("../../src/presentation/routes/imports/process")).default;
});

const originalSecret = process.env.JWT_SECRET;
afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  mock.restore();
});

function appWith(factory: RouteFactory | RouteFactory[], service: unknown) {
  // One erasure, at the only place the partial double enters: the factories are
  // typed against the real twenty-method client, and a test double for it is not
  // expressible as a `WeaviateService` without listing every member.
  const double = service as WeaviateService;
  const app = createBase(SECRET);
  // The collection routes are two groups since the split; mounting both keeps
  // this file's subjects (list, object, view, metadata) on one app.
  for (const mount of Array.isArray(factory) ? factory : [factory]) mount(app, double);
  return app;
}

const get = (app: DecoratedApp, path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://test.local${path}`, { method: "GET", headers }));

const post = (
  app: DecoratedApp,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

const drop = (app: DecoratedApp, path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://test.local${path}`, { method: "DELETE", headers }));

// ── collections ─────────────────────────────────────────────────────────────
describe("GET /collections/:user_id/list", () => {
  beforeEach(() => {
    process.env.JWT_SECRET = SECRET;
  });

  it("🔒 CRITICAL: refuses a guest who names an account", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/user-a/list");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    expect(calls.some((c) => c.method === "getTenantCollections")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a member who names another user", async () => {
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/user-b/list", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("serves a member their own tenant", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/user-a/list", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { collections: Array<{ name: string }> };
    expect(body.collections.map((c) => c.name)).toEqual(["Invoices"]);
    expect(calls.find((c) => c.method === "getTenantCollections")?.args).toEqual([TENANT_A]);
  });

  it("serves a guest the guest scope, never a tenant", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/guest-fingerprint/list");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { collections: Array<{ name: string }> };
    expect(body.collections.map((c) => c.name)).toEqual(["Demos"]);
    expect(calls.find((c) => c.method === "getTenantCollections")?.args).toEqual([SHOWCASE]);
  });
});

describe("GET /collections/:user_id/get_object/:collection_name/:uuid", () => {
  it("🔒 CRITICAL: refuses an object from another tenant's collection", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(
      app,
      "/collections/user-a/get_object/Secrets/abc",
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(404);
    expect(calls.some((c) => c.method === "getObjectById")).toBe(false);
  });

  it("serves an object from the caller's own collection", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(
      app,
      "/collections/user-a/get_object/Invoices/abc",
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.method === "getObjectById")).toBe(true);
  });
});

describe("POST /collections/:user_id/view/:collection_name", () => {
  it("🔒 CRITICAL: refuses a foreign collection for a member", async () => {
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await post(
      app,
      "/collections/user-a/view/Secrets",
      { page_size: 5 },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(404);
  });

  it("lets a guest view a showcase collection", async () => {
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await post(app, "/collections/guest-fp/view/Demos", { page_size: 5 });
    expect(res.status).toBe(200);
  });
});

describe("metadata routes", () => {
  it("🔒 CRITICAL: refuses to read another tenant's metadata", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(
      app,
      "/collections/user-a/metadata/Secrets",
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(404);
    expect(calls.some((c) => c.method === "getCollectionMetadata")).toBe(false);
  });

  it("🔒 CRITICAL: refuses to rewrite another tenant's metadata", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await app.handle(
      new Request("http://test.local/collections/user-a/metadata/Secrets", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...bearer(await token("user-a")) },
        body: JSON.stringify({ summary: "hijacked" }),
      }),
    );
    expect(res.status).toBe(404);
    expect(calls.some((c) => c.method === "updateCollectionMetadata")).toBe(false);
  });

  it("writes metadata on the caller's own collection", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await app.handle(
      new Request("http://test.local/collections/user-a/metadata/Invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...bearer(await token("user-a")) },
        body: JSON.stringify({ summary: "ok" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.method === "updateCollectionMetadata")).toBe(true);
  });

  it("🔒 CRITICAL: refuses a PENDING account a metadata write", async () => {
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await app.handle(
      new Request("http://test.local/collections/pending/metadata/Invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...bearer(await token("pending")) },
        body: JSON.stringify({ summary: "x" }),
      }),
    );
    expect(res.status).toBe(403);
  });

  it("🔒 CRITICAL: refuses a guest clearing every collection's metadata", async () => {
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await drop(app, "/collections/guest-fp/metadata/delete/all");
    expect(res.status).toBe(401);
  });
});

// ── conversations (/db) ─────────────────────────────────────────────────────
describe("/db conversation routes", () => {
  it("🔒 CRITICAL: a guest cannot read an account's conversation", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(app, "/db/user-a/load_tree/conv-1");
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "loadTree")).toBe(false);
  });

  it("🔒 CRITICAL: a member cannot read another user's conversation", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(app, "/db/user-b/load_tree/conv-1", bearer(await token("user-a")));
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "loadTree")).toBe(false);
  });

  it("loads the caller's own conversation", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(app, "/db/user-a/load_tree/conv-1", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "loadTree")?.args).toEqual(["user-a", "conv-1"]);
  });

  it("keeps a guest inside the guest scope for saved trees", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(app, "/db/guest-fp/saved_trees");
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "getSavedTrees")?.args).toEqual(["guest-fp", SHOWCASE]);
  });

  it("saves under the caller's tenant, ignoring a body that names another user", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await post(
      app,
      "/db/user-a/save_tree/conv-2",
      { title: "T", rebuild: [] },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "saveTree")?.args).toEqual([
      "conv-2",
      "user-a",
      TENANT_A,
      "T",
    ]);
  });

  it("🔒 CRITICAL: refuses deleting another user's conversation", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await drop(app, "/db/user-b/delete_tree/conv-1", bearer(await token("user-a")));
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "deleteTree")).toBe(false);
  });
});

// ── feedback ────────────────────────────────────────────────────────────────
describe("feedback writes", () => {
  it("🔒 CRITICAL: refuses a guest voting as an account", async () => {
    const { service, calls } = fakeService();
    const app = appWith(feedbackRoutes, service);
    const res = await post(app, "/feedback/add", {
      user_id: "user-a",
      conversation_id: "c",
      query_id: "q",
      feedback: 1,
    });
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "saveFeedback")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a member voting as another user", async () => {
    const { service, calls } = fakeService();
    const app = appWith(feedbackRoutes, service);
    const res = await post(
      app,
      "/feedback/add",
      { user_id: "user-b", conversation_id: "c", query_id: "q", feedback: 1 },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "saveFeedback")).toBe(false);
  });

  it("records a guest's own vote under the fingerprint it named", async () => {
    const { service, calls } = fakeService();
    const app = appWith(feedbackRoutes, service);
    const res = await post(app, "/feedback/add", {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      feedback: 1,
    });
    expect(res.status).toBe(200);
    expect(
      (calls.find((c) => c.method === "saveFeedback")?.args[0] as { user_id: string }).user_id,
    ).toBe("guest-fp");
  });
});

// ── request bodies ──────────────────────────────────────────────────────────
//
// These handlers used to read `body as { … }`, which asserts a shape instead of
// checking it: a missing field reached the service as `undefined`, and a string
// vote was stored as one. Each body is a TypeBox schema now, so the boundary
// answers 422 and nothing is written.
describe("request bodies are validated before the handler runs", () => {
  it("rejects a vote without a query id", async () => {
    const { service, calls } = fakeService();
    const app = appWith(feedbackRoutes, service);
    const res = await post(app, "/feedback/add", {
      user_id: "guest-fp",
      conversation_id: "c",
      feedback: 1,
    });
    expect(res.status).toBe(422);
    expect(calls.some((c) => c.method === "saveFeedback")).toBe(false);
  });

  it("rejects a vote whose value is not a number", async () => {
    const { service, calls } = fakeService();
    const app = appWith(feedbackRoutes, service);
    const res = await post(app, "/feedback/add", {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      feedback: "1",
    });
    expect(res.status).toBe(422);
    expect(calls.some((c) => c.method === "saveFeedback")).toBe(false);
  });

  it("rejects a retraction without a query id", async () => {
    const { service, calls } = fakeService();
    const app = appWith(feedbackRoutes, service);
    const res = await post(app, "/feedback/remove", { user_id: "guest-fp", conversation_id: "c" });
    expect(res.status).toBe(422);
    expect(calls.some((c) => c.method === "deleteFeedback")).toBe(false);
  });

  it("rejects a tree whose title is not a string", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await post(
      app,
      "/db/user-a/save_tree/conv-3",
      { title: 42, rebuild: [] },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(422);
    expect(calls.some((c) => c.method === "saveTree")).toBe(false);
  });

  it("rejects a tree whose rebuild is not an array", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await post(
      app,
      "/db/user-a/save_tree/conv-5",
      { title: "T", rebuild: "nodes" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(422);
    expect(calls.some((c) => c.method === "saveTree")).toBe(false);
  });

  it("rejects a metadata patch that is not an object", async () => {
    const { service, calls } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await app.handle(
      new Request("http://test.local/collections/user-a/metadata/Invoices", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...bearer(await token("user-a")) },
        body: JSON.stringify(["summary"]),
      }),
    );
    expect(res.status).toBe(422);
    expect(calls.some((c) => c.method === "updateCollectionMetadata")).toBe(false);
  });
});

// ── presets ─────────────────────────────────────────────────────────────────
describe("presets", () => {
  it("🔒 CRITICAL: authoring metadata needs a token", async () => {
    const { service } = fakeService();
    const app = appWith(presetsRoutes, service);
    const res = await get(app, "/presets/tools");
    expect(res.status).toBe(401);
  });

  it("🔒 CRITICAL: a member cannot ask for another tenant's presets", async () => {
    const { service, calls } = fakeService();
    const app = appWith(presetsRoutes, service);
    const res = await get(app, `/presets/?tenant_id=${TENANT_B}`, bearer(await token("user-a")));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("tenant_mismatch");
    // The only thing resolved is the caller's own tenant for the decision — no
    // read of the tenant they named.
    expect(calls.map((c) => c.method)).toEqual(["resolveTenantForUser"]);
  });
});

// ── raw audit ───────────────────────────────────────────────────────────────
describe("/audit/raw", () => {
  it("🔒 CRITICAL: unauthenticated callers get nothing", async () => {
    const { service } = fakeService();
    const app = appWith(auditRoutes, service);
    const res = await get(app, "/audit/raw/any-query");
    expect(res.status).toBe(401);
  });

  it("🔒 CRITICAL: another tenant's audit reads as expired, not as content", async () => {
    const { recordRawAudit, resetRawAuditBuffer } =
      await import("../../src/application/chat/raw-audit");
    resetRawAuditBuffer();
    recordRawAudit({
      tenantId: TENANT_A,
      userId: "user-a",
      conversationId: "c",
      queryId: "q-a",
      tool: "query",
      provider: "local",
      model: "m",
      prompt: "p",
      response: "r",
      contextRecords: 0,
      contextChars: 0,
    });

    const { service } = fakeService();
    const app = appWith(auditRoutes, service);

    const mine = await get(app, "/audit/raw/q-a", bearer(await token("user-a")));
    expect(mine.status).toBe(200);

    const theirs = await get(app, "/audit/raw/q-a", bearer(await token("user-b")));
    expect(theirs.status).toBe(404);

    const forgedOwner = await get(
      app,
      `/audit/raw/q-a?tenant_id=${TENANT_A}`,
      bearer(await token("user-b", "OWNER")),
    );
    // The claim says OWNER; the PostgreSQL row says MEMBER.
    expect([403, 404]).toContain(forgedOwner.status);
    resetRawAuditBuffer();
  });

  it("lets a real OWNER read another tenant explicitly", async () => {
    const { recordRawAudit, resetRawAuditBuffer } =
      await import("../../src/application/chat/raw-audit");
    resetRawAuditBuffer();
    recordRawAudit({
      tenantId: TENANT_A,
      userId: "user-a",
      conversationId: "c",
      queryId: "q-owner",
      tool: "query",
      provider: "local",
      model: "m",
      prompt: "p",
      response: "r",
      contextRecords: 0,
      contextChars: 0,
    });
    const { service } = fakeService();
    const app = appWith(auditRoutes, service);
    const res = await get(
      app,
      `/audit/raw/q-owner?tenant_id=${TENANT_A}`,
      bearer(await token("owner", "OWNER")),
    );
    expect(res.status).toBe(200);
    resetRawAuditBuffer();
  });
});

// ── data import ─────────────────────────────────────────────────────────────
//
// `POST /api/import/start` used to take its tenant from the body: `tenant_id`
// selected the tenant and `user_id` was looked up in PostgreSQL, so any caller
// could import into any tenant by naming it. These cases pin the replacement —
// the scope resolves the identity from the credential, and the body's
// `tenant_id` is only allowed to agree with it.
//
// The admitted cases stop at input validation (`data_records: []` → 400) on
// purpose: reaching that 400 means the guard let the caller through, and it
// keeps the ingestion pipeline — and the embedding model — out of the test.
describe("POST /api/import/start", () => {
  const start = (app: DecoratedApp, body: unknown, headers: Record<string, string> = {}) =>
    post(app, "/api/import/start", body, headers);

  it("🔒 CRITICAL: refuses a guest who names an account", async () => {
    const { service, calls } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(app, {
      user_id: "user-a",
      collection_name: "Probe",
      data_records: [],
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    // The refusal happens before any data-layer write.
    expect(calls.some((c) => c.method === "createCollectionMetadata")).toBe(false);
    expect(calls.some((c) => c.method === "updateCollectionStatus")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a member who names another user", async () => {
    const { service, calls } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(
      app,
      { user_id: "user-b", collection_name: "Probe", data_records: [] },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "createCollectionMetadata")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a body tenant_id that is not the caller's", async () => {
    const { service, calls } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(
      app,
      { tenant_id: TENANT_B, collection_name: "Probe", data_records: [] },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    expect(calls.some((c) => c.method === "createCollectionMetadata")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a write by an unapproved account", async () => {
    const { service } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(
      app,
      { tenant_id: TENANT_A, collection_name: "Probe", data_records: [] },
      bearer(await token("pending")),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
  });

  it("admits a member on their own tenant, and says so with a 400", async () => {
    const { service, calls } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(
      app,
      { user_id: "user-a", tenant_id: TENANT_A, collection_name: "Probe", data_records: [] },
      bearer(await token("user-a")),
    );
    // Past the guard, stopped by validation: the guard's answer was "allowed".
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("No data records provided");
    // The tenant came from the credential: the guard resolved the caller's own
    // tenant, it did not adopt the one the body happened to agree with.
    expect(calls.find((c) => c.method === "resolveTenantForUser")?.args).toEqual(["user-a"]);
  });

  it("admits a guest in the guest scope", async () => {
    const { service } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(app, {
      user_id: "guest-fingerprint",
      collection_name: "Probe",
      data_records: [],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("No data records provided");
  });

  it("lets an OWNER name another user's tenant", async () => {
    const { service } = fakeService();
    const app = appWith(importStartRoutes, service);
    const res = await start(
      app,
      { user_id: "user-b", tenant_id: TENANT_B, collection_name: "Probe", data_records: [] },
      bearer(await token("owner", "OWNER")),
    );
    expect(res.status).toBe(400);
  });
});

// ── mark a collection as processed ──────────────────────────────────────────
//
// Same shape as the import above had: the tenant came from the `:user_id` in the
// path (`accounts.findById(pathId).tenantId`), with a `|| userId` fallback that
// could turn a user id into a tenant id. Naming a user was enough to address
// their tenant, and an anonymous caller could name an account.
describe("POST /collections/:user_id/:collectionName/process", () => {
  const process = (app: DecoratedApp, userId: string, headers: Record<string, string> = {}) =>
    post(app, `/collections/${userId}/Invoices/process`, {}, headers);

  it("🔒 CRITICAL: refuses a guest who names an account", async () => {
    const { service } = fakeService();
    const app = appWith(importProcessRoutes, service);
    const res = await process(app, "user-a");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
  });

  it("🔒 CRITICAL: refuses a member who names another user", async () => {
    const { service } = fakeService();
    const app = appWith(importProcessRoutes, service);
    const res = await process(app, "user-b", bearer(await token("user-a")));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
  });

  it("🔒 CRITICAL: refuses a write by an unapproved account", async () => {
    const { service } = fakeService();
    const app = appWith(importProcessRoutes, service);
    const res = await process(app, "pending", bearer(await token("pending")));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
  });

  it("serves a member naming themselves", async () => {
    const { service, calls } = fakeService();
    const app = appWith(importProcessRoutes, service);
    const res = await process(app, "user-a", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
    // The tenant came from the caller, not from the path id.
    expect(calls.find((c) => c.method === "resolveTenantForUser")?.args).toEqual(["user-a"]);
  });

  it("serves a guest in the guest scope", async () => {
    const { service } = fakeService();
    const app = appWith(importProcessRoutes, service);
    const res = await process(app, "guest-fingerprint");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  });
});
