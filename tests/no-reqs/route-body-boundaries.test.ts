import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { createBase } from "../../src/app/base";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { inertRuntimeControl } from "../support/runtime-control";
import { weaviateDouble } from "./support/weaviate-double";
import { fetchStub } from "./support/fetch-stub";
import createImportStartRoutes from "../../src/presentation/routes/imports/start";
import createImportProcessRoutes from "../../src/presentation/routes/imports/process";
import createCollectionsReadRoutes from "../../src/presentation/routes/collections-read";
import createCollectionsMetadataRoutes from "../../src/presentation/routes/collections-metadata";
import { createApiModelRoutes } from "../../src/presentation/routes/api/model-library";

/**
 * The four bodies that were still asserted rather than validated, after the
 * import split gave them a home.
 *
 * Each case sends the shape a bug produces. Rejection happens at the boundary,
 * before the guard resolves an identity or the pipeline touches Weaviate, so no
 * service double is exercised — the doubles below exist to satisfy the factory
 * parameters, and the fetch stub keeps a regression from reaching a model.
 */

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: { findUnique: async () => null, findMany: async () => [] },
  },
}));

const SECRET = "route-body-secret-at-least-32-chars";
const SHOWCASE = "tenant-showcase";

const realFetch = globalThis.fetch;
beforeAll(() => {
  process.env.JWT_SECRET = SECRET;
  globalThis.fetch = fetchStub(() =>
    Promise.reject(new Error("route-body-boundaries: no network in this suite")),
  );
});
afterAll(() => {
  globalThis.fetch = realFetch;
  mock.restore();
});

function service() {
  return weaviateDouble({
    resolveTenantForUser: async () => SHOWCASE,
    getShowcaseTenantId: async () => SHOWCASE,
    getTenantCollections: async () => [],
  });
}

function app() {
  const base = createBase(SECRET);
  createImportStartRoutes(base, service());
  createImportProcessRoutes(base, service());
  createCollectionsReadRoutes(base, service());
  createCollectionsMetadataRoutes(base, service());
  // Cloud mode so `apply-model-config` answers its own 400 before it can spawn
  // anything: this suite must not touch the GPU stack, and the inert port makes
  // that structural rather than a property of the current mode.
  const runtime = new RuntimeState();
  runtime.setProcessingMode("cloud");
  return createApiModelRoutes(base, runtime, inertRuntimeControl());
}

const post = (path: string, body: unknown) =>
  app().handle(
    new Request(`http://test.local${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

/**
 * The import route keeps its own 400s for missing fields (the wizard shows those
 * messages), so acceptance is proved by reaching one of them rather than 422.
 */
describe("POST /api/import/start", () => {
  it("rejects records that are not a list", async () => {
    const res = await post("/api/import/start", {
      user_id: "guest-fingerprint",
      collection_name: "Probe",
      data_records: "not-a-list",
    });
    expect(res.status).toBe(422);
  });

  it("coerces a scalar embedder config to an empty one rather than failing", async () => {
    // Elysia decodes an object-typed property instead of rejecting a scalar, so
    // this arrives as `{}` — the same as omitting it. A wrong *field* type inside
    // it still fails; see the display-mapping case below.
    const res = await post("/api/import/start", {
      user_id: "guest-fingerprint",
      collection_name: "Probe",
      data_records: [],
      embedder_config: "local",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("No data records provided");
  });

  it("rejects a display mapping whose value is not a string", async () => {
    const res = await post("/api/import/start", {
      user_id: "guest-fingerprint",
      collection_name: "Probe",
      data_records: [],
      field_display_types: { price: 12 },
    });
    expect(res.status).toBe(422);
  });

  it("accepts the documented payload and keeps the handler's own 400", async () => {
    const res = await post("/api/import/start", {
      user_id: "guest-fingerprint",
      collection_name: "Probe",
      data_records: [],
      embedder_config: { provider: "local", model: "m", vectorField: "vector" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("No data records provided");
  });
});

describe("POST /collections/:user_id/view/:collection_name", () => {
  it("rejects a page size that is not a number", async () => {
    const res = await post("/collections/guest-fp/view/Demos", { page_size: "20" });
    expect(res.status).toBe(422);
  });

  it("rejects an ascending flag that is not a boolean", async () => {
    const res = await post("/collections/guest-fp/view/Demos", { ascending: "yes" });
    expect(res.status).toBe(422);
  });

  it("accepts a page request and defaults what was omitted", async () => {
    // Past validation: the guest scope resolves, the collection is not registered
    // in the double, and the route answers its own 404.
    const res = await post("/collections/guest-fp/view/Demos", { page_size: 5 });
    expect(res.status).toBe(404);
  });
});

describe("POST /api/custom/plan-stack", () => {
  it("rejects a body without the GPU size the plan needs", async () => {
    const res = await post("/api/custom/plan-stack", { flash: "m" });
    expect(res.status).toBe(422);
  });

  it("rejects a GPU size that is not a number", async () => {
    const res = await post("/api/custom/plan-stack", { gpu_gb: "24" });
    expect(res.status).toBe(422);
  });

  it("plans a stack for the documented payload", async () => {
    const res = await post("/api/custom/plan-stack", { gpu_gb: 24, stack_mode: "flash" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  });
});

describe("POST /api/custom/apply-model-config", () => {
  it("rejects a model alias that is not a string", async () => {
    const res = await post("/api/custom/apply-model-config", { flash: 42 });
    expect(res.status).toBe(422);
  });

  it("accepts the documented payload and keeps the local-mode 400", async () => {
    const res = await post("/api/custom/apply-model-config", {
      flash: "qwen-3.5-flash",
      flash_ctx: 32768,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("only meaningful in local");
  });
});
