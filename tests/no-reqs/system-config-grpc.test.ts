import { afterEach, beforeEach, beforeAll, afterAll, describe, expect, it, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { SystemConfig } from "../../src/presentation/routes/system-config";
import type { ScopeTenantPort } from "../../src/application/tenancy/caller-scope";
import type { ConfigStore } from "../../src/shared/config-store";

/**
 * The diagnostics page must report the endpoint the client dials.
 *
 * `GET /system/config` used to build `weaviate.grpcUrl` from `WEAVIATE_GRPC_URL`,
 * a variable the Weaviate client never reads, so the admin page could show
 * `my-cluster.weaviate.cloud:50051` while every object read went to the host in
 * `WEAVIATE_URL` on 50051 — or to an override nobody could see. The report now
 * asks `resolveWeaviateEndpoints()`, the same function `connectWeaviateV3()` uses,
 * and `WEAVIATE_GRPC_URL` is set below to a third, deliberately wrong value so a
 * regression that consults it again fails here instead of in production.
 *
 * Each test gets its own store. The route module used to be the store, so a
 * PATCH here changed what every later test in the process read.
 *
 * The sections are owner-only, so every request here carries an owner's token
 * and the user row behind it. The gate itself is asserted in
 * `route-isolation.test.ts`; this file is about what the report says.
 */

const SECRET = "system-config-test-secret-at-least-32-x";
const STALE_URL = "stale.example:50999";
const OWNER = { id: "owner", role: "OWNER", status: "APPROVED", tenantId: null };

// The scope guard reads the user row through the repository, which reads prisma.
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: { user: { findUnique: async () => OWNER } },
}));

/** The two lookups scoping needs; neither endpoint report depends on them. */
const SCOPE_PORT: ScopeTenantPort = {
  getUserTenants: async () => [],
  getShowcaseTenantId: async () => "tenant-showcase",
};

interface GrpcReport {
  grpcUrl?: string;
  grpcPort?: number;
  grpcSecure?: boolean;
}

// No return annotation: the factory hands back a chained Elysia whose type cannot be
// re-annotated as `DecoratedApp` (two nominal instances of the same name), so the
// factory's return is dropped and the base it was mounted on drives the requests.
/** The store this test owns; recreated before each case. */
let store: ConfigStore<SystemConfig>;
let createStore: () => ConfigStore<SystemConfig>;
let mountRoutes: (
  app: DecoratedApp,
  port: ScopeTenantPort,
  store?: ConfigStore<SystemConfig>,
) => unknown;
let owner: Record<string, string>;

const mount = (given: ConfigStore<SystemConfig> = store) => {
  const app = createBase(SECRET);
  mountRoutes(app, SCOPE_PORT, given);
  return app;
};

const get = async (path: string): Promise<Response> =>
  mount().handle(new Request(`http://test.local${path}`, { method: "GET", headers: owner }));

const patch = async (path: string, body: unknown): Promise<Response> =>
  mount().handle(
    new Request(`http://test.local${path}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...owner },
      body: JSON.stringify(body),
    }),
  );

const saved = { ...process.env };
const originalSecret = process.env.JWT_SECRET;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  const routes = await import("../../src/presentation/routes/system-config");
  mountRoutes = routes.createSystemConfigRoutes;
  createStore = routes.createSystemConfigStore;
  store = createStore();
  const token = await new SignJWT({ userId: OWNER.id, email: "owner@example.test", role: "OWNER" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
  owner = { authorization: `Bearer ${token}` };
});

afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  mock.restore();
});

beforeEach(() => {
  store = createStore();
  process.env.WEAVIATE_URL = "http://weaviate.internal:8080";
  process.env.WEAVIATE_GRPC_HOST = "grpc.internal";
  process.env.WEAVIATE_GRPC_PORT = "50061";
  process.env.WEAVIATE_GRPC_SECURE = "true";
  process.env.WEAVIATE_GRPC_URL = STALE_URL;
});

afterEach(() => {
  for (const key of [
    "WEAVIATE_URL",
    "WEAVIATE_GRPC_HOST",
    "WEAVIATE_GRPC_PORT",
    "WEAVIATE_GRPC_SECURE",
    "WEAVIATE_GRPC_URL",
  ]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("GET /system/config — the reported gRPC endpoint", () => {
  it("🔒 reports the host, port and scheme the client resolves", async () => {
    const res = await get("/system/config");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { config: { weaviate: GrpcReport } };

    expect(body.config.weaviate.grpcUrl).toBe("grpc.internal:50061");
    expect(body.config.weaviate.grpcPort).toBe(50061);
    expect(body.config.weaviate.grpcSecure).toBe(true);
    // The variable the client ignores must not leak into the report.
    expect(body.config.weaviate.grpcUrl).not.toBe(STALE_URL);
  });

  it("reports the same endpoint on the legacy weaviateService section", async () => {
    const res = await get("/system/config");
    const body = (await res.json()) as { config: { weaviateService: GrpcReport } };
    expect(body.config.weaviateService.grpcUrl).toBe("grpc.internal:50061");
  });

  it("derives host and scheme from WEAVIATE_URL when no gRPC override is set", async () => {
    delete process.env.WEAVIATE_GRPC_HOST;
    delete process.env.WEAVIATE_GRPC_PORT;
    delete process.env.WEAVIATE_GRPC_SECURE;

    const res = await get("/system/config/weaviate");
    const body = (await res.json()) as { config: GrpcReport };

    // Host follows the HTTP side, and an http:// URL means plaintext gRPC — not
    // the "anything but false is secure" default this report used to apply.
    expect(body.config.grpcUrl).toBe("weaviate.internal:50051");
    expect(body.config.grpcSecure).toBe(false);
  });

  it("cannot be made to disagree by a PATCH to the stored section", async () => {
    const res = await patch("/system/config/weaviate", { grpcUrl: "elsewhere.example:1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { config: GrpcReport };
    // The store is editable; the endpoint is not. The response says what is used.
    expect(body.config.grpcUrl).toBe("grpc.internal:50061");

    const reread = await get("/system/config/weaviate");
    const again = (await reread.json()) as { config: GrpcReport };
    expect(again.config.grpcUrl).toBe("grpc.internal:50061");
  });
});

describe("the config store", () => {
  it("should keep a PATCH inside the store it was given", async () => {
    const patched = await patch("/system/config/weaviate", {
      url: "http://patched.example:9999",
    });
    expect(patched.status).toBe(200);
    const written = (await patched.json()) as { config?: { url?: string } };
    expect(written.config?.url).toBe("http://patched.example:9999");

    const here = (await (await get("/system/config/weaviate")).json()) as {
      config: { url?: string };
    };
    expect(here.config.url).toBe("http://patched.example:9999");

    // A second store starts from the seed: the write did not escape the route
    // module into every other caller in the process.
    const other = await mount(createStore()).handle(
      new Request("http://test.local/system/config/weaviate", { method: "GET", headers: owner }),
    );
    const there = (await other.json()) as { config: { url?: string } };
    expect(there.config.url).not.toBe("http://patched.example:9999");
  });
});
