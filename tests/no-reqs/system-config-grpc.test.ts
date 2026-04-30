import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createBase } from "../../src/app/base";
import { createSystemConfigRoutes } from "../../src/presentation/routes/system-config";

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
 */

const SECRET = "system-config-test-secret-at-least-32-x";
const STALE_URL = "stale.example:50999";

interface GrpcReport {
  grpcUrl?: string;
  grpcPort?: number;
  grpcSecure?: boolean;
}

// No return annotation: the factory hands back a chained Elysia whose type cannot be
// re-annotated as `DecoratedApp` (two nominal instances of the same name), so both
// sides are left to infer from the same module instance.
const mount = () => createSystemConfigRoutes(createBase(SECRET));

const get = async (path: string): Promise<Response> =>
  mount().handle(new Request(`http://test.local${path}`, { method: "GET" }));

const patch = async (path: string, body: unknown): Promise<Response> =>
  mount().handle(
    new Request(`http://test.local${path}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const saved = { ...process.env };

beforeEach(() => {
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
