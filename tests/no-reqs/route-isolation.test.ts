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

import { describe, it, expect, beforeAll, beforeEach, afterAll, mock, spyOn } from "bun:test";
import { SignJWT } from "jose";
import { CONVERSATION_PAGE_MAX, conversationPageRequest } from "@enviria/contracts";
import type { ConversationPageRequest } from "@enviria/contracts";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
import type { StoredVote } from "../../src/infrastructure/weaviate/feedback";
import type { FeedbackRoutesDeps } from "../../src/presentation/routes/feedback";
import type { SystemConfig } from "../../src/presentation/routes/system-config";
import type { ConfigStore } from "../../src/shared/config-store";
import type { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import {
  GraphPresetService,
  type GraphPresetRow,
} from "../../src/application/presets/graph-preset-service";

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
  // An approved account that has never saved: the provisioning branch exists for
  // this row, and the point of the test is that it provisions for the caller.
  { id: "newcomer", role: "MEMBER", status: "APPROVED", tenantId: null, name: "Newcomer" },
];

const findUser = (id: string) => USERS.find((u) => u.id === id) ?? null;

// ── collection grants (Settings → Access Control) ───────────────────────────
// Empty by default: every collection is open to its tenant. A test restricts a
// collection by pushing rows here, then asserts the read routes honour them.
let GRANTS: Array<{ tenantId: string; collectionName: string; userId: string }> = [];

// ── prisma mock (routes and the scope guard both read the user row) ──────────
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => findUser(where.id),
      findMany: async () => USERS,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = findUser(where.id);
        return row ? { ...row, ...data } : null;
      },
    },
    collectionAccess: {
      findMany: async ({ where }: { where: { tenantId: string } }) =>
        GRANTS.filter((g) => g.tenantId === where.tenantId),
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
  /** The votes the feedback store reads back, keyed by query id. */
  votes?: Record<string, StoredVote>;
  /** Conversations a delete already removed. Every other id still exists. */
  deletedConversations?: string[];
  /**
   * Which tenant owns each config id. Unset means the double answers every id,
   * which is what the raw-audit cases need; set means an id nobody owns reads as
   * no row at all, which is what the config-write cases need.
   */
  configOwners?: Record<string, string>;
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
    getSavedTrees: async (userId: string, tenantId: string, page: ConversationPageRequest) => {
      record("getSavedTrees", [userId, tenantId, page]);
      return {
        trees: { conv1: { title: "t", last_update_time: "2026-11-13T12:00:00.000Z" } },
        total: 1,
      };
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
    conversationExists: async (conversationId: string) => {
      record("conversationExists", [conversationId]);
      return !(options.deletedConversations ?? []).includes(conversationId);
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
    deleteFeedbackForConversation: async (userId: string, conversationId: string) => {
      record("deleteFeedbackForConversation", [userId, conversationId]);
      return true;
    },
    listFeedback: async (args: Record<string, unknown>) => {
      record("listFeedback", [args]);
      return { properties: {}, items: [], total: 0 };
    },
    loadFeedback: async (params: {
      user_id: string;
      conversation_id: string;
      query_id: string;
    }) => {
      record("loadFeedback", [params]);
      return options.votes?.[params.query_id] ?? null;
    },
    feedbackForConversation: async (userId: string, conversationId: string) => {
      record("feedbackForConversation", [userId, conversationId]);
      return { q1: 1 };
    },

    // tenant config (raw audit capability)
    getTenantConfigs: async (tenantId: string) => {
      record("getTenantConfigs", [tenantId]);
      return options.tenantConfigs ?? [{ uuid: `${tenantId}-cfg`, is_default: true }];
    },
    getTenantConfig: async (uuid: string) => {
      record("getTenantConfig", [uuid]);
      if (options.configOwners && !(uuid in options.configOwners)) return null;
      return { backend: { settings: { RAW_AUDIT_ENABLED: true } } };
    },
    getTenantConfigFor: async (tenantId: string, uuid: string) => {
      record("getTenantConfigFor", [tenantId, uuid]);
      if (options.configOwners) {
        return options.configOwners[uuid] === tenantId
          ? { backend: { settings: { RAW_AUDIT_ENABLED: true } } }
          : null;
      }
      return { backend: { settings: { RAW_AUDIT_ENABLED: true } } };
    },
    saveTenantConfig: async (args: Record<string, unknown>) => {
      record("saveTenantConfig", [args]);
      return { uuid: args.id };
    },
    deleteTenantConfig: async (uuid: string) => {
      record("deleteTenantConfig", [uuid]);
      return true;
    },
    clearDefaultConfigs: async (tenantId: string, exceptId: string) => {
      record("clearDefaultConfigs", [tenantId, exceptId]);
      return true;
    },

    // provisioning (the save route's first-save branch)
    createTenant: async (tenantId: string, name: string, userId: string) => {
      record("createTenant", [tenantId, name, userId]);
      return true;
    },
    createRole: async (roleId: string, tenantId: string, name: string, permissions: string[]) => {
      record("createRole", [roleId, tenantId, name, permissions]);
      return true;
    },
    assignUserToTenant: async (userId: string, tenantId: string, roleId: string) => {
      record("assignUserToTenant", [userId, tenantId, roleId]);
      return true;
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
//
// The third parameter is not uniform across the factories: the import routes
// take an ingestion port, and the feedback routes take the runner a re-run
// needs. Only the feedback ones are mounted with it here.
interface RouteFactory {
  (app: DecoratedApp, service: WeaviateService): unknown;
}

/**
 * The feedback routes: the data layer, plus the way to run a turn.
 *
 * A re-run is a second turn, so the routes need a way to run one. They do not
 * need to know how a turn is put together, and they say so by taking a runner
 * rather than a pipeline.
 */
interface FeedbackRouteFactory {
  (app: DecoratedApp, service: WeaviateService, deps: FeedbackRoutesDeps): unknown;
}

/**
 * The config routes, read and write: the data layer, plus the runtime whose
 * inference slots a model-alias change hot-swaps and a loaded config syncs. The
 * frontend-only patch does not touch the runtime, but the factory takes it for
 * the save route beside it.
 */
interface ConfigRouteFactory {
  (app: DecoratedApp, service: WeaviateService, runtime: RuntimeState): unknown;
}

/**
 * The system config routes: the data layer the owner gate resolves through,
 * plus the store they read and write. The store is a parameter so a denied
 * write can be proven not to have landed, rather than inferred from a status.
 */
interface SystemConfigRouteFactory {
  (app: DecoratedApp, service: WeaviateService, store?: ConfigStore<SystemConfig>): unknown;
}

/**
 * The runner the feedback routes are mounted with, when nothing else is asked
 * for.
 *
 * A re-run drives a real turn; this file exercises the write routes, so the
 * runner reports a turn that never reached an answer. It is a double, not a
 * default in the product: the composition root always supplies a real one.
 */
const NO_TURN: FeedbackRoutesDeps = {
  runTurn: async () => ({ completed: false, answer: "" }),
};

let collectionsRoutes: RouteFactory;
let collectionsMetadataRoutes: RouteFactory;
let dbRoutes: RouteFactory;
let feedbackRoutes: FeedbackRouteFactory;
let presetsRoutes: RouteFactory;
let auditRoutes: RouteFactory;
let importStartRoutes: RouteFactory;
let importProcessRoutes: RouteFactory;
let configWriteRoutes: ConfigRouteFactory;
let configReadRoutes: ConfigRouteFactory;
let systemConfigRoutes: SystemConfigRouteFactory;
let newSystemConfigStore: () => ConfigStore<SystemConfig>;
let RuntimeStateCtor: new () => RuntimeState;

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
  configWriteRoutes = (await import("../../src/presentation/routes/user-config/write"))
    .createUserConfigWriteRoutes;
  configReadRoutes = (await import("../../src/presentation/routes/user-config/read"))
    .createUserConfigReadRoutes;
  const systemConfig = await import("../../src/presentation/routes/system-config");
  systemConfigRoutes = systemConfig.createSystemConfigRoutes;
  newSystemConfigStore = systemConfig.createSystemConfigStore;
  RuntimeStateCtor = (await import("../../src/infrastructure/inference/runtime/runtime-state"))
    .RuntimeState;
});

const originalSecret = process.env.JWT_SECRET;
afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  mock.restore();
});

beforeEach(() => {
  GRANTS = [];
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

/**
 * The feedback routes, mounted on their own app.
 *
 * They are not mounted through `appWith` because they take one dependency the
 * other factories do not: the runner a re-run drives.
 */
function feedbackApp(service: unknown, deps: FeedbackRoutesDeps = NO_TURN) {
  const double = service as WeaviateService;
  const app = createBase(SECRET);
  feedbackRoutes(app, double, deps);
  return app;
}

/** A config route group, mounted with the runtime the factory asks for. */
function configApp(factory: ConfigRouteFactory, service: unknown) {
  const double = service as WeaviateService;
  const app = createBase(SECRET);
  factory(app, double, new RuntimeStateCtor());
  return app;
}

const configWriteApp = (service: unknown) => configApp(configWriteRoutes, service);
const configReadApp = (service: unknown) => configApp(configReadRoutes, service);

/** The system config routes, mounted on a store the caller can inspect. */
function systemConfigApp(service: unknown, store: ConfigStore<SystemConfig>) {
  const double = service as WeaviateService;
  const app = createBase(SECRET);
  systemConfigRoutes(app, double, store);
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

const patch = (
  app: DecoratedApp,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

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

  it("🔒 hides a collection restricted to another member", async () => {
    GRANTS = [{ tenantId: TENANT_A, collectionName: "Invoices", userId: "user-b" }];
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/user-a/list", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { collections: Array<{ name: string }> };
    expect(body.collections.map((c) => c.name)).toEqual([]);
  });

  it("shows a member the collection they are granted", async () => {
    GRANTS = [{ tenantId: TENANT_A, collectionName: "Invoices", userId: "user-a" }];
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/user-a/list", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { collections: Array<{ name: string }> };
    expect(body.collections.map((c) => c.name)).toEqual(["Invoices"]);
  });

  it("lets an admin bypass the grant restriction", async () => {
    GRANTS = [{ tenantId: TENANT_A, collectionName: "Invoices", userId: "user-b" }];
    const { service } = fakeService();
    const app = appWith([collectionsRoutes, collectionsMetadataRoutes], service);
    const res = await get(app, "/collections/admin-a/list", bearer(await token("admin-a")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { collections: Array<{ name: string }> };
    expect(body.collections.map((c) => c.name)).toEqual(["Invoices"]);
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

  it("answers with the ratings the caller cast on the conversation", async () => {
    // The transcript alone is not enough: a chat that rebuilds it without the
    // ratings shows the reader no rating on an answer they rated.
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(app, "/db/user-a/load_tree/conv-1", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ feedback: { q1: 1 } });
    expect(calls.find((c) => c.method === "feedbackForConversation")?.args).toEqual([
      "user-a",
      "conv-1",
    ]);
  });

  it("keeps a guest inside the guest scope for saved trees", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(app, "/db/guest-fp/saved_trees");
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "getSavedTrees")?.args).toEqual([
      "guest-fp",
      SHOWCASE,
      conversationPageRequest(),
    ]);
  });

  it("reads the page of history the caller asked for", async () => {
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(
      app,
      "/db/user-a/saved_trees?limit=20&offset=40",
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "getSavedTrees")?.args).toEqual([
      "user-a",
      TENANT_A,
      { limit: 20, offset: 40 },
    ]);
    expect(await res.json()).toMatchObject({ total: 1, limit: 20, offset: 40, error: "" });
  });

  it("bounds a page that asks for the whole history", async () => {
    // The unbounded read is what truncated the list at the store's own default.
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await get(
      app,
      "/db/user-a/saved_trees?limit=100000",
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "getSavedTrees")?.args[2]).toEqual({
      limit: CONVERSATION_PAGE_MAX,
      offset: 0,
    });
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

  it("🔒 CRITICAL: clears the conversation's votes before the transcript", async () => {
    // A vote keeps the whole turn as JSON, so deleting only the transcript left
    // the answer readable through the re-run. The votes go first: if they cannot
    // be cleared, the transcript stays and the delete can be tried again.
    const { service, calls } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await drop(app, "/db/user-a/delete_tree/conv-1", bearer(await token("user-a")));
    expect(res.status).toBe(200);

    const votes = calls.findIndex((c) => c.method === "deleteFeedbackForConversation");
    const tree = calls.findIndex((c) => c.method === "deleteTree");
    expect(votes).toBeGreaterThanOrEqual(0);
    expect(votes).toBeLessThan(tree);
    expect(calls[votes]?.args).toEqual(["user-a", "conv-1"]);
  });

  it("drops the deleted conversation's buffered raw audit", async () => {
    // The audit buffer lives in this process, so it does not die with the
    // Weaviate object: a deleted conversation used to keep answering
    // /audit/raw for the rest of the TTL.
    const { recordRawCall, resetRawAuditBuffer, getRawAuditRecord } =
      await import("../../src/application/chat/raw-audit");
    resetRawAuditBuffer();
    recordRawCall(
      {
        tenantId: TENANT_A,
        userId: "user-a",
        conversationId: "conv-deleted",
        queryId: "q-deleted",
      },
      {
        id: "answer-1",
        kind: "answer",
        model: "m",
        provider: "local",
        url: "http://localhost/v1/chat/completions",
        request: { messages: [] },
        response: { text: "r" },
        started_at: 0,
        duration_ms: 1,
      },
    );

    const { service } = fakeService();
    const app = appWith(dbRoutes, service);
    const res = await drop(
      app,
      "/db/user-a/delete_tree/conv-deleted",
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    expect(getRawAuditRecord(TENANT_A, "q-deleted")).toBeNull();
    resetRawAuditBuffer();
  });
});

// ── feedback ────────────────────────────────────────────────────────────────
describe("feedback writes", () => {
  it("🔒 CRITICAL: refuses a guest voting as an account", async () => {
    const { service, calls } = fakeService();
    const app = feedbackApp(service);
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
    const app = feedbackApp(service);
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
    const app = feedbackApp(service);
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

// ── feedback re-runs ────────────────────────────────────────────────────────
//
// A re-run is the one write that does something rather than storing something:
// it runs a second turn. It is therefore the write with the most ways to be
// wrong, and each of them is a refusal that must happen before the turn runs.
describe("feedback re-runs", () => {
  const aVote = (overrides: Partial<StoredVote> = {}): StoredVote => ({
    feedback: 0,
    tenant_id: TENANT_A,
    history: { query: "What is it?", answer: "The first answer." },
    ...overrides,
  });

  it("🔒 CRITICAL: refuses a member re-running another user's turn", async () => {
    const { service, calls } = fakeService({ votes: { q: aVote() } });
    const app = feedbackApp(service);
    const res = await post(
      app,
      "/feedback/rerun",
      { user_id: "user-b", conversation_id: "c", query_id: "q" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "loadFeedback")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a guest re-running as an account", async () => {
    const { service, calls } = fakeService({ votes: { q: aVote() } });
    const app = feedbackApp(service);
    const res = await post(app, "/feedback/rerun", {
      user_id: "user-a",
      conversation_id: "c",
      query_id: "q",
    });
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "loadFeedback")).toBe(false);
  });

  it("refuses a turn nobody rated", async () => {
    const { service } = fakeService();
    const app = feedbackApp(service);
    const res = await post(
      app,
      "/feedback/rerun",
      { user_id: "user-a", conversation_id: "c", query_id: "q" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(404);
  });

  it("🔒 CRITICAL: refuses a vote that belongs to another tenant", async () => {
    const { service } = fakeService({ votes: { q: aVote({ tenant_id: TENANT_B }) } });
    const app = feedbackApp(service);
    const res = await post(
      app,
      "/feedback/rerun",
      { user_id: "user-a", conversation_id: "c", query_id: "q" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
  });

  it("refuses a rating that kept no history", async () => {
    const { service } = fakeService({ votes: { q: aVote({ history: null }) } });
    const app = feedbackApp(service);
    const res = await post(
      app,
      "/feedback/rerun",
      { user_id: "user-a", conversation_id: "c", query_id: "q" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(409);
  });

  it("🔒 CRITICAL: refuses a turn whose conversation was deleted", async () => {
    // The vote can outlive the delete: a guest asks, then signs in in the same
    // browser and rates, so the vote is filed under an id the delete never
    // named. Its history is the whole answer, and it must not be read back.
    const ran: string[] = [];
    const { service, calls } = fakeService({
      votes: { q: aVote() },
      deletedConversations: ["c"],
    });
    const app = feedbackApp(service, {
      runTurn: async (input) => {
        ran.push(input.queryId);
        return { completed: true, answer: "The answer that was deleted." };
      },
    });
    const res = await post(
      app,
      "/feedback/rerun",
      { user_id: "user-a", conversation_id: "c", query_id: "q" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(404);
    expect(ran).toEqual([]);
    expect(calls.find((c) => c.method === "conversationExists")?.args).toEqual(["c"]);
  });

  it("answers again for the caller's own vote", async () => {
    const { service } = fakeService({ votes: { q: aVote() } });
    const app = feedbackApp(service, {
      runTurn: async () => ({ completed: true, answer: "The second answer." }),
    });
    const res = await post(
      app,
      "/feedback/rerun",
      { user_id: "user-a", conversation_id: "c", query_id: "q" },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { error: string; query_id: string; answer: string };
    expect(body.error).toBe("");
    expect(body.answer).toBe("The second answer.");
    expect(body.query_id).not.toBe("");
  });

  it("records the re-run in the audit trail", async () => {
    // A re-run is the one write that spends a turn, so the log has to say who
    // ran it, for which tenant, and which turn it produced. Without that line a
    // reader of the log cannot tell a re-run from a turn nobody asked for.
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      const { service } = fakeService({ votes: { q: aVote() } });
      const app = feedbackApp(service, {
        runTurn: async () => ({ completed: true, answer: "The second answer." }),
      });
      const res = await post(
        app,
        "/feedback/rerun",
        { user_id: "user-a", conversation_id: "c", query_id: "q" },
        bearer(await token("user-a")),
      );
      expect(res.status).toBe(200);

      const audit = lines.find((line) => line.includes("RERUN FEEDBACK"));
      expect(audit).toBeDefined();
      expect(audit).toContain("user=user-a");
      expect(audit).toContain("query=q");
      expect(audit).toContain(`tenant=${TENANT_A}`);
    } finally {
      log.mockRestore();
    }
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
    const app = feedbackApp(service);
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
    const app = feedbackApp(service);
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
    const app = feedbackApp(service);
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
    expect(calls.map((c) => c.method)).toEqual(["getUserTenants"]);
  });

  // DELETE and set-default used to ignore `?tenant_id=`, so an OWNER naming
  // another tenant was silently scoped back to its own (or refused for having
  // none). These pin the pass-through: the named tenant reaches the service.
  const row = (tenantId: string): GraphPresetRow => ({
    id: "p1",
    tenant_id: tenantId,
    name: "P",
    is_default: true,
    graph: { nodes: {}, edges: [] },
    author_id: "owner",
    schema_version: 1,
    created_at: "",
    updated_at: "",
  });

  it("lets an OWNER delete another tenant's preset by naming it", async () => {
    const spy = spyOn(GraphPresetService.prototype, "deletePreset").mockResolvedValue(true);
    try {
      const { service } = fakeService();
      const app = appWith(presetsRoutes, service);
      const res = await drop(
        app,
        `/presets/p1?tenant_id=${TENANT_B}`,
        bearer(await token("owner", "OWNER")),
      );
      expect(res.status).toBe(200);
      expect(spy.mock.calls).toEqual([[TENANT_B, "p1"]]);
    } finally {
      spy.mockRestore();
    }
  });

  it("lets an OWNER set another tenant's default by naming it", async () => {
    const spy = spyOn(GraphPresetService.prototype, "setDefaultPreset").mockResolvedValue(
      row(TENANT_B),
    );
    try {
      const { service } = fakeService();
      const app = appWith(presetsRoutes, service);
      const res = await post(
        app,
        `/presets/p1/default?tenant_id=${TENANT_B}`,
        {},
        bearer(await token("owner", "OWNER")),
      );
      expect(res.status).toBe(200);
      expect(spy.mock.calls).toEqual([[TENANT_B, "p1"]]);
    } finally {
      spy.mockRestore();
    }
  });

  it("🔒 CRITICAL: a member cannot delete another tenant's preset", async () => {
    const spy = spyOn(GraphPresetService.prototype, "deletePreset").mockResolvedValue(true);
    try {
      const { service } = fakeService();
      const app = appWith(presetsRoutes, service);
      const res = await drop(
        app,
        `/presets/p1?tenant_id=${TENANT_B}`,
        bearer(await token("user-a")),
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
      expect(spy.mock.calls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("scopes an admin's delete to its own tenant when none is named", async () => {
    const spy = spyOn(GraphPresetService.prototype, "deletePreset").mockResolvedValue(true);
    try {
      const { service } = fakeService();
      const app = appWith(presetsRoutes, service);
      const res = await drop(app, "/presets/p1", bearer(await token("admin-a", "ADMIN")));
      expect(res.status).toBe(200);
      expect(spy.mock.calls).toEqual([[TENANT_A, "p1"]]);
    } finally {
      spy.mockRestore();
    }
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
    const { recordRawCall, resetRawAuditBuffer } =
      await import("../../src/application/chat/raw-audit");
    resetRawAuditBuffer();
    recordRawCall(
      {
        tenantId: TENANT_A,
        userId: "user-a",
        conversationId: "c",
        queryId: "q-a",
      },
      {
        id: "answer-1",
        kind: "answer",
        model: "m",
        provider: "local",
        url: "http://localhost/v1/chat/completions",
        request: { messages: [] },
        response: { text: "r" },
        started_at: 0,
        duration_ms: 1,
      },
    );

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
    const { recordRawCall, resetRawAuditBuffer } =
      await import("../../src/application/chat/raw-audit");
    resetRawAuditBuffer();
    recordRawCall(
      {
        tenantId: TENANT_A,
        userId: "user-a",
        conversationId: "c",
        queryId: "q-owner",
      },
      {
        id: "answer-1",
        kind: "answer",
        model: "m",
        provider: "local",
        url: "http://localhost/v1/chat/completions",
        request: { messages: [] },
        response: { text: "r" },
        started_at: 0,
        duration_ms: 1,
      },
    );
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
    expect(calls.find((c) => c.method === "getUserTenants")?.args).toEqual(["user-a"]);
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
    expect(calls.find((c) => c.method === "getUserTenants")?.args).toEqual(["user-a"]);
  });

  it("serves a guest in the guest scope", async () => {
    const { service } = fakeService();
    const app = appWith(importProcessRoutes, service);
    const res = await process(app, "guest-fingerprint");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  });
});

// ── the frontend-only config patch ──────────────────────────────────────────
//
// This route took its tenant from the `:user_id` in the path: `getUserTenants`
// on the named id, then a write against that tenant. Naming a user was enough
// to rewrite their configuration, and an anonymous caller could name an
// account. The read path beside it already resolves the caller instead.
//
// The fields it writes are inert today. The timeouts among them are about to
// be enforced, which is what turns this from a curiosity into a way to set
// another tenant's deadlines — so the hole is closed before they are wired.
describe("PATCH /user/config/frontend_config/:user_id", () => {
  const patchConfig = (app: DecoratedApp, userId: string, headers: Record<string, string> = {}) =>
    patch(app, `/user/config/frontend_config/${userId}`, { tree_timeout: 300000 }, headers);

  it("🔒 CRITICAL: refuses a guest who names an account", async () => {
    const { service, calls } = fakeService();
    const app = configWriteApp(service);
    const res = await patchConfig(app, "user-a");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
    expect(calls.some((c) => c.method === "saveTenantConfig")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a member who names another user", async () => {
    const { service, calls } = fakeService();
    const app = configWriteApp(service);
    const res = await patchConfig(app, "user-b", bearer(await token("user-a")));
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.method === "saveTenantConfig")).toBe(false);
  });

  it("🔒 CRITICAL: refuses a write by an unapproved account", async () => {
    const { service, calls } = fakeService();
    const app = configWriteApp(service);
    const res = await patchConfig(app, "pending", bearer(await token("pending")));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
    expect(calls.some((c) => c.method === "saveTenantConfig")).toBe(false);
  });

  it("writes the caller's own tenant, resolved from the credential", async () => {
    const { service, calls } = fakeService();
    const app = configWriteApp(service);
    const res = await patchConfig(app, "user-a", bearer(await token("user-a")));
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "saveTenantConfig")?.args[0]).toMatchObject({
      tenant_id: TENANT_A,
      user_id: "user-a",
    });
    // The path id is a claim, not a lookup: the tenant came from the guard.
    expect(calls.find((c) => c.method === "getUserTenants")?.args).toEqual(["user-a"]);
  });

  it("keeps a guest inside the guest scope", async () => {
    const { service, calls } = fakeService();
    const app = configWriteApp(service);
    const res = await patchConfig(app, "guest-fingerprint");
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.method === "saveTenantConfig")?.args[0]).toMatchObject({
      tenant_id: SHOWCASE,
    });
  });
});

// ── the deployment config ───────────────────────────────────────────────────
//
// `/system/config*` reported the whole deployment — Weaviate endpoints, storage,
// auth, the model catalogue — and accepted a PATCH of any section, apiKeys
// included, with no credential at all. Masking the secrets on the way out hid
// the values but not the topology, and the write side was not masked: anyone
// who could reach the port could replace the keys the deployment calls out with.
//
// This is deployment material, so the gate is the owner's row, the same one
// `/settings/owner` reads. A tenant ADMIN administer their tenant, not the
// deployment, and is refused here.
describe("/system/config — the owner gate", () => {
  const OWNER_KEY = "sk-owner-set-this";

  it("🔒 CRITICAL: refuses an anonymous read of the deployment config", async () => {
    const { service } = fakeService();
    const res = await get(systemConfigApp(service, newSystemConfigStore()), "/system/config");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
  });

  it("🔒 CRITICAL: refuses a member", async () => {
    const { service } = fakeService();
    const app = systemConfigApp(service, newSystemConfigStore());
    const res = await get(app, "/system/config", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("🔒 CRITICAL: refuses a tenant admin, who owns a tenant and not the deployment", async () => {
    const { service } = fakeService();
    const app = systemConfigApp(service, newSystemConfigStore());
    const res = await get(app, "/system/config", bearer(await token("admin-a", "ADMIN")));
    expect(res.status).toBe(403);
  });

  it("answers the owner", async () => {
    const { service } = fakeService();
    const app = systemConfigApp(service, newSystemConfigStore());
    const res = await get(app, "/system/config", bearer(await token("owner", "OWNER")));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  });

  it("🔒 CRITICAL: refuses an anonymous write and leaves the store alone", async () => {
    const { service } = fakeService();
    const store = newSystemConfigStore();
    const app = systemConfigApp(service, store);
    const res = await patch(app, "/system/config/apiKeys", { openaiKey: OWNER_KEY });
    expect(res.status).toBe(403);
    expect(store.get().apiKeys.openaiKey).not.toBe(OWNER_KEY);
  });

  it("🔒 CRITICAL: refuses a member's write and leaves the store alone", async () => {
    const { service } = fakeService();
    const store = newSystemConfigStore();
    const app = systemConfigApp(service, store);
    const res = await patch(
      app,
      "/system/config/apiKeys",
      { openaiKey: OWNER_KEY },
      bearer(await token("user-a")),
    );
    expect(res.status).toBe(403);
    expect(store.get().apiKeys.openaiKey).not.toBe(OWNER_KEY);
  });

  it("lets the owner write a section", async () => {
    const { service } = fakeService();
    const store = newSystemConfigStore();
    const app = systemConfigApp(service, store);
    const res = await patch(
      app,
      "/system/config/apiKeys",
      { openaiKey: OWNER_KEY },
      bearer(await token("owner", "OWNER")),
    );
    expect(res.status).toBe(200);
    expect(store.get().apiKeys.openaiKey).toBe(OWNER_KEY);
  });

  it("gates the single-section read too", async () => {
    const { service } = fakeService();
    const app = systemConfigApp(service, newSystemConfigStore());
    const res = await get(app, "/system/config/weaviate", bearer(await token("user-a")));
    expect(res.status).toBe(403);
  });

  it("gates the connectivity probe, which dials the stored endpoints", async () => {
    const { service } = fakeService();
    const app = systemConfigApp(service, newSystemConfigStore());
    const res = await post(app, "/system/config/validate", {});
    expect(res.status).toBe(403);
  });

  it("gates the schema listing, which names every editable section", async () => {
    const { service } = fakeService();
    const app = systemConfigApp(service, newSystemConfigStore());
    const res = await get(app, "/system/config/schema");
    expect(res.status).toBe(403);
  });
});

// ── the live config write routes ────────────────────────────────────────────
//
// Save, create and delete are the routes the app actually calls, and all three
// took their tenant from the `:user_id` in the path. Save went further: when the
// named user had no tenant it created one and granted it an admin role, so
// naming an id could conjure a privileged tenant for somebody else. Delete did
// not look at a tenant at all — a config id was enough to destroy a config.
//
// The config id is a claim too. `saveTenantConfig` reads the row unscoped,
// deletes it and re-creates it under the caller's tenant, so an id belonging to
// another tenant was a way to destroy that tenant's configuration, not merely
// to read it. Scoping the tenant alone does not close that; the id has to be
// either already ours or genuinely new.
describe("the live config write routes", () => {
  const OWNERS = { "config-a": TENANT_A, "config-b": TENANT_B, "config-demo": SHOWCASE };
  const owners = () => fakeService({ configOwners: OWNERS });
  const saved = (calls: FakeCall[]) => calls.find((c) => c.method === "saveTenantConfig");
  const called = (calls: FakeCall[], method: string) => calls.some((c) => c.method === method);

  const saveBody = (configId: string) => ({
    name: "Saved",
    // No model aliases: the save route hot-swaps local slots when they change,
    // and these cases are about who may write, not about the inference stack.
    config: { id: configId, name: "Saved", settings: {} },
    frontend_config: { tree_timeout: 300000 },
    default: false,
  });
  const save = (
    app: DecoratedApp,
    userId: string,
    configId: string,
    headers: Record<string, string> = {},
  ) => post(app, `/user/config/${userId}/${configId}`, saveBody(configId), headers);

  describe("POST /user/config/:user_id/:config_id", () => {
    it("🔒 CRITICAL: refuses a guest who names an account, and provisions nothing", async () => {
      const { service, calls } = owners();
      const res = await save(configWriteApp(service), "user-a", "config-new");
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
      expect(saved(calls)).toBeUndefined();
      expect(called(calls, "createTenant")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a member who names another user, and provisions nothing", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await save(app, "user-b", "config-new", bearer(await token("user-a")));
      expect(res.status).toBe(403);
      expect(saved(calls)).toBeUndefined();
      expect(called(calls, "createTenant")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a write by an unapproved account", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await save(app, "pending", "config-new", bearer(await token("pending")));
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("forbidden");
      expect(saved(calls)).toBeUndefined();
    });

    it("saves a new config into the caller's own tenant", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await save(app, "user-a", "config-new", bearer(await token("user-a")));
      expect(res.status).toBe(200);
      expect(saved(calls)?.args[0]).toMatchObject({
        id: "config-new",
        tenant_id: TENANT_A,
        user_id: "user-a",
      });
    });

    it("🔒 CRITICAL: refuses a config id another tenant owns, and writes nothing", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await save(app, "user-a", "config-b", bearer(await token("user-a")));
      expect(res.status).toBe(404);
      expect(saved(calls)).toBeUndefined();
    });

    it("updates a config id the caller's tenant already owns", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await save(app, "user-a", "config-a", bearer(await token("user-a")));
      expect(res.status).toBe(200);
      expect(saved(calls)?.args[0]).toMatchObject({ id: "config-a", tenant_id: TENANT_A });
    });

    it("keeps a guest inside the showcase tenant, with no account provisioning", async () => {
      const { service, calls } = owners();
      const res = await save(configWriteApp(service), "guest-fingerprint", "config-new");
      expect(res.status).toBe(200);
      expect(saved(calls)?.args[0]).toMatchObject({ tenant_id: SHOWCASE });
      expect(called(calls, "createTenant")).toBe(false);
      expect(called(calls, "createRole")).toBe(false);
    });

    it("provisions a tenant for the caller, never for a named id", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await save(app, "newcomer", "config-new", bearer(await token("newcomer")));
      expect(res.status).toBe(200);

      const provisioned = calls.find((c) => c.method === "createTenant");
      expect(provisioned?.args[2]).toBe("newcomer");
      expect(calls.find((c) => c.method === "assignUserToTenant")?.args[0]).toBe("newcomer");
      // The config lands in the tenant that was just created for this caller.
      expect(saved(calls)?.args[0]).toMatchObject({
        tenant_id: provisioned?.args[0],
        user_id: "newcomer",
      });
    });
  });

  describe("POST /user/config/:user_id/new", () => {
    it("🔒 CRITICAL: refuses a member who names another user", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await post(app, "/user/config/user-b/new", {}, bearer(await token("user-a")));
      expect(res.status).toBe(403);
      expect(saved(calls)).toBeUndefined();
    });

    it("creates a config in the caller's own tenant", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await post(app, "/user/config/user-a/new", {}, bearer(await token("user-a")));
      expect(res.status).toBe(200);
      // The name is this route's own: it proves `/new` was matched, rather than
      // the save route beside it treating "new" as a config id.
      expect(saved(calls)?.args[0]).toMatchObject({
        tenant_id: TENANT_A,
        user_id: "user-a",
        name: "New Config",
      });
    });

    it("still refuses a guest, who has no tenant to create a config in", async () => {
      const { service, calls } = owners();
      const res = await post(configWriteApp(service), "/user/config/guest-fingerprint/new", {});
      expect(res.status).toBe(400);
      expect(saved(calls)).toBeUndefined();
    });
  });

  describe("DELETE /user/config/:user_id/:config_id", () => {
    it("🔒 CRITICAL: refuses a guest who names an account", async () => {
      const { service, calls } = owners();
      const res = await drop(configWriteApp(service), "/user/config/user-a/config-a");
      expect(res.status).toBe(403);
      expect(called(calls, "deleteTenantConfig")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a member who names another user", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await drop(app, "/user/config/user-b/config-b", bearer(await token("user-a")));
      expect(res.status).toBe(403);
      expect(called(calls, "deleteTenantConfig")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a config id another tenant owns", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await drop(app, "/user/config/user-a/config-b", bearer(await token("user-a")));
      expect(res.status).toBe(404);
      expect(called(calls, "deleteTenantConfig")).toBe(false);
    });

    it("deletes a config the caller's tenant owns", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await drop(app, "/user/config/user-a/config-a", bearer(await token("user-a")));
      expect(res.status).toBe(200);
      expect(calls.find((c) => c.method === "deleteTenantConfig")?.args[0]).toBe("config-a");
    });

    it("lets a guest delete inside the showcase tenant", async () => {
      const { service, calls } = owners();
      const app = configWriteApp(service);
      const res = await drop(app, "/user/config/guest-fingerprint/config-demo");
      expect(res.status).toBe(200);
      expect(calls.find((c) => c.method === "deleteTenantConfig")?.args[0]).toBe("config-demo");
    });
  });
});

// ── the config read routes ──────────────────────────────────────────────────
//
// The write group above resolves the caller; three of the four reads did not.
// `/list` and the active-config read took their tenant from the `:user_id` in
// the path, so naming an account was enough to enumerate its configurations.
// The single-config read took no tenant at all: a config id on its own returned
// another tenant's prompts, model settings and masked credentials to anybody
// who could reach the port, anonymous callers included.
//
// Only `/load` was scoped, which is why the app appeared to work: the reads it
// actually uses were the unscoped ones.
describe("the config read routes", () => {
  const OWNERS = { "config-a": TENANT_A, "config-b": TENANT_B, "config-demo": SHOWCASE };
  const owners = () => fakeService({ configOwners: OWNERS });
  const called = (calls: FakeCall[], method: string) => calls.some((c) => c.method === method);
  const argsOf = (calls: FakeCall[], method: string) =>
    calls.find((c) => c.method === method)?.args;

  describe("GET /user/config/:user_id/list", () => {
    const list = (app: DecoratedApp, userId: string, headers: Record<string, string> = {}) =>
      get(app, `/user/config/${userId}/list`, headers);

    it("🔒 CRITICAL: refuses a guest who names an account, and lists nothing", async () => {
      const { service, calls } = fakeService();
      const res = await list(configReadApp(service), "user-a");
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
      expect(called(calls, "getTenantConfigs")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a member who names another user", async () => {
      const { service, calls } = fakeService();
      const app = configReadApp(service);
      const res = await list(app, "user-b", bearer(await token("user-a")));
      expect(res.status).toBe(403);
      expect(called(calls, "getTenantConfigs")).toBe(false);
    });

    it("lists the caller's own tenant, resolved from the credential", async () => {
      const { service, calls } = fakeService();
      const app = configReadApp(service);
      const res = await list(app, "user-a", bearer(await token("user-a")));
      expect(res.status).toBe(200);
      expect(argsOf(calls, "getTenantConfigs")).toEqual([TENANT_A]);
      const body = (await res.json()) as { configs: Array<{ config_id: string }> };
      expect(body.configs[0]?.config_id).toBe(`${TENANT_A}-cfg`);
    });

    it("keeps a guest inside the showcase tenant", async () => {
      const { service, calls } = fakeService();
      const res = await list(configReadApp(service), "guest-fingerprint");
      expect(res.status).toBe(200);
      expect(argsOf(calls, "getTenantConfigs")).toEqual([SHOWCASE]);
    });

    it("answers an empty list for a caller with no tenant, not somebody else's", async () => {
      const { service, calls } = fakeService();
      const app = configReadApp(service);
      const res = await list(app, "newcomer", bearer(await token("newcomer")));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { configs: unknown[]; warnings: string[] };
      expect(body.configs).toEqual([]);
      expect(body.warnings).toEqual(["User has no tenants"]);
      expect(called(calls, "getTenantConfigs")).toBe(false);
    });
  });

  describe("GET /user/config/:user_id", () => {
    const active = (app: DecoratedApp, userId: string, headers: Record<string, string> = {}) =>
      get(app, `/user/config/${userId}`, headers);

    it("🔒 CRITICAL: refuses a guest who names an account, and reads nothing", async () => {
      const { service, calls } = fakeService();
      const res = await active(configReadApp(service), "user-a");
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
      expect(called(calls, "getTenantConfigs")).toBe(false);
      expect(called(calls, "getTenantConfig")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a member who names another user", async () => {
      const { service, calls } = fakeService();
      const app = configReadApp(service);
      const res = await active(app, "user-b", bearer(await token("user-a")));
      expect(res.status).toBe(403);
      expect(called(calls, "getTenantConfigs")).toBe(false);
    });

    it("serves the caller's own tenant, and reads its default config scoped", async () => {
      const { service, calls } = fakeService();
      const app = configReadApp(service);
      const res = await active(app, "user-a", bearer(await token("user-a")));
      expect(res.status).toBe(200);
      expect(argsOf(calls, "getTenantConfigs")).toEqual([TENANT_A]);
      // The id came from this tenant's own list, and is read back against it.
      expect(argsOf(calls, "getTenantConfigFor")).toEqual([TENANT_A, `${TENANT_A}-cfg`]);
      expect(called(calls, "getTenantConfig")).toBe(false);
    });

    it("keeps a guest inside the showcase tenant", async () => {
      const { service, calls } = fakeService();
      const res = await active(configReadApp(service), "guest-fingerprint");
      expect(res.status).toBe(200);
      expect(argsOf(calls, "getTenantConfigs")).toEqual([SHOWCASE]);
    });

    it("answers built-in defaults for a caller with no tenant", async () => {
      const { service, calls } = fakeService();
      const app = configReadApp(service);
      const res = await active(app, "newcomer", bearer(await token("newcomer")));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { config: { id: string } };
      expect(body.config.id).toBe("guest-config-newcomer");
      expect(called(calls, "getTenantConfigs")).toBe(false);
    });
  });

  describe("GET /user/config/:user_id/:config_id", () => {
    const one = (
      app: DecoratedApp,
      userId: string,
      configId: string,
      headers: Record<string, string> = {},
    ) => get(app, `/user/config/${userId}/${configId}`, headers);

    it("🔒 CRITICAL: refuses a guest who names an account, and reads nothing", async () => {
      const { service, calls } = owners();
      const res = await one(configReadApp(service), "user-a", "config-a");
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("tenant_mismatch");
      expect(called(calls, "getTenantConfig")).toBe(false);
      expect(called(calls, "getTenantConfigFor")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a member who names another user", async () => {
      const { service, calls } = owners();
      const app = configReadApp(service);
      const res = await one(app, "user-b", "config-b", bearer(await token("user-a")));
      expect(res.status).toBe(403);
      expect(called(calls, "getTenantConfigFor")).toBe(false);
    });

    it("🔒 CRITICAL: refuses a config id another tenant owns, and never reads it unscoped", async () => {
      const { service, calls } = owners();
      const app = configReadApp(service);
      const res = await one(app, "user-a", "config-b", bearer(await token("user-a")));
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe("Config not found");
      // The unscoped read is the hole: it must not be reached at all.
      expect(called(calls, "getTenantConfig")).toBe(false);
    });

    it("serves a config the caller's tenant owns", async () => {
      const { service, calls } = owners();
      const app = configReadApp(service);
      const res = await one(app, "user-a", "config-a", bearer(await token("user-a")));
      expect(res.status).toBe(200);
      expect(argsOf(calls, "getTenantConfigFor")).toEqual([TENANT_A, "config-a"]);
    });

    it("lets a guest read inside the showcase tenant", async () => {
      const { service, calls } = owners();
      const res = await one(configReadApp(service), "guest-fingerprint", "config-demo");
      expect(res.status).toBe(200);
      expect(argsOf(calls, "getTenantConfigFor")).toEqual([SHOWCASE, "config-demo"]);
    });

    it("🔒 CRITICAL: refuses a caller with no tenant rather than reading by id alone", async () => {
      const { service, calls } = owners();
      const app = configReadApp(service);
      const res = await one(app, "newcomer", "config-a", bearer(await token("newcomer")));
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("forbidden");
      expect(called(calls, "getTenantConfig")).toBe(false);
      expect(called(calls, "getTenantConfigFor")).toBe(false);
    });
  });
});
