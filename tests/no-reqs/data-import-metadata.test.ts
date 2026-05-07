import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
import type { IngestionManager } from "../../src/application/embeddings/ingestion-manager";
import type { EmbeddedObject } from "../../src/application/embeddings/types";
import { at } from "../support/narrow";

/**
 * `POST /api/import/start`, driven to its metadata write.
 *
 * The display-mapping resolution has its own unit tests; what they cannot show is
 * whether the handler passes the request's mapping into the collection metadata
 * at all. Reaching that line through the real pipeline means embedding a file —
 * loading a transformer and downloading a model — so the ingestion manager is
 * injected (`IngestionPort`, one method) and the Weaviate REST calls the route
 * makes are stubbed. Everything else is the real handler: the guard, the batch
 * insert, the metadata build.
 *
 * The stub covers exactly three endpoints — /v1/meta, /v1/schema and
 * /v1/batch/objects — so a fourth call added to the route fails loudly here
 * instead of silently passing.
 */

const SECRET = "import-route-secret-at-least-32-chars";
const TENANT_A = "tenant-a";
const SHOWCASE = "tenant-showcase";

const ACCOUNT = {
  id: "user-a",
  role: "MEMBER",
  status: "APPROVED",
  tenantId: TENANT_A,
};

// Registered before the route module is imported: the guard reaches PostgreSQL
// through the prisma singleton.
void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === ACCOUNT.id ? ACCOUNT : null,
      findMany: async () => [ACCOUNT],
    },
  },
}));

// One method of the pipeline, taken from the class so a signature change is a
// compile error here rather than a silent divergence in the double.
type IngestionDouble = Pick<IngestionManager, "ingestFiles">;

type ImportStartFactory = (
  app: DecoratedApp,
  service: WeaviateService,
  ingestion: IngestionDouble,
) => unknown;

let importStartRoutes: ImportStartFactory;

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  process.env.WEAVIATE_URL = "http://weaviate.test:8080";
  const module = await import("../../src/presentation/routes/imports/start");
  importStartRoutes = module.default;
});

// ── the three REST calls the handler makes ──────────────────────────────────
interface FetchCall {
  url: string;
  body?: string;
}

function stubWeaviate(collectionName = "Invoices"): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.endsWith("/v1/meta")) return new Response("{}", { status: 200 });
    if (url.endsWith("/v1/schema")) {
      // The class already exists with an index type, so the route skips the
      // delete/recreate branch and goes straight to embedding.
      return Response.json({ classes: [{ class: collectionName, vectorIndexType: "hnsw" }] });
    }
    if (url.endsWith("/v1/batch/objects")) {
      return Response.json([{ id: "obj-1" }, { id: "obj-2" }]);
    }
    return new Response(`unexpected call: ${url}`, { status: 404 });
  }) as typeof fetch;
  return calls;
}

function embeddedObjects(): EmbeddedObject[] {
  return [0, 1].map((i) => ({
    className: "Invoices",
    properties: {
      content: `row ${i}`,
      chunkIndex: i,
      fileName: "invoices.json",
      file_name: "invoices.json",
      category: "invoice",
    },
    vector: [0.1, 0.2],
    metadata: {
      sourceType: "csv",
      fileName: "invoices.json",
      fileId: `file-${i}`,
      chunkIndex: i,
      userId: ACCOUNT.id,
      organizationId: TENANT_A,
      roles: [ACCOUNT.role],
      uploadedAt: new Date().toISOString(),
      modelProvider: "local",
      modelName: "m",
    },
  }));
}

// ── the service, narrowed to what this path touches ─────────────────────────
function fakeService() {
  const metadata: Record<string, unknown>[] = [];
  const service = {
    resolveTenantForUser: async () => TENANT_A,
    getShowcaseTenantId: async () => SHOWCASE,
    v3Client: async () => ({
      collections: {
        get: () => ({ config: { addProperty: async () => undefined } }),
        delete: async () => undefined,
        createFromSchema: async () => undefined,
      },
    }),
    createCollectionMetadata: async (args: Record<string, unknown>) => {
      metadata.push(args);
      return "meta-1";
    },
    updateCollectionStatus: async () => true,
  };
  return { service, metadata };
}

async function startImport(app: DecoratedApp, body: Record<string, unknown>): Promise<Response> {
  const token = await new SignJWT({
    userId: ACCOUNT.id,
    email: "user-a@example.test",
    role: ACCOUNT.role,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));

  return app.handle(
    new Request("http://test.local/api/import/start", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    }),
  );
}

function harness() {
  const calls = stubWeaviate();
  const { service, metadata } = fakeService();
  const app = createBase(SECRET);
  const ingestion: IngestionDouble = {
    ingestFiles: async () => ({
      success: true,
      summary: { totalFiles: 1, totalChunks: 2 },
      embeddedObjects: embeddedObjects(),
    }),
  };
  // One erasure, at the only place the partial double enters — the same seam
  // route-isolation.test.ts uses: a WeaviateService cannot be written as a double
  // without listing fifty members, and the route only touches five of them.
  mount(app, service as unknown, ingestion);
  return { app, metadata, calls };
}

function mount(app: DecoratedApp, service: unknown, ingestion: IngestionDouble): void {
  importStartRoutes(app, service as WeaviateService, ingestion);
}

function metadataJson(record: Record<string, unknown>): {
  display_mappings?: Record<string, string>;
} {
  return JSON.parse(String(record.metadata_json)) as { display_mappings?: Record<string, string> };
}

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("POST /api/import/start — display mappings reach the collection metadata", () => {
  it("writes the top-level field_display_types the UI sends", async () => {
    const { app, metadata } = harness();
    const res = await startImport(app, {
      user_id: ACCOUNT.id,
      tenant_id: TENANT_A,
      collection_name: "Invoices",
      data_records: [{ price: 12, logo: "x.png", notes: "n" }],
      embedder_config: { provider: "local", model: "m" },
      field_display_types: { price: "chart_bar", logo: "image" },
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
    expect(metadata.length).toBe(1);
    // The wiring under test: the request's mapping is what the collection keeps.
    expect(metadataJson(at(metadata)).display_mappings).toEqual({
      price: "chart_bar",
      logo: "image",
    });
  });

  it("still honours the nested placement", async () => {
    const { app, metadata } = harness();
    const res = await startImport(app, {
      user_id: ACCOUNT.id,
      tenant_id: TENANT_A,
      collection_name: "Invoices",
      data_records: [{ price: 12 }],
      embedder_config: {
        provider: "local",
        model: "m",
        field_display_types: { price: "chart_line" },
      },
    });

    expect(res.status).toBe(200);
    expect(metadataJson(at(metadata)).display_mappings).toEqual({ price: "chart_line" });
  });

  it("writes the objects under the tenant the credential resolved", async () => {
    const { app, calls } = harness();
    await startImport(app, {
      user_id: ACCOUNT.id,
      tenant_id: TENANT_A,
      collection_name: "Invoices",
      data_records: [{ price: 12 }],
      field_display_types: { price: "chart_bar" },
    });

    const batch = calls.find((c) => c.url.endsWith("/v1/batch/objects"));
    expect(batch).toBeDefined();
    const payload = JSON.parse(String(batch?.body)) as {
      objects: { properties: { tenant_id: string } }[];
    };
    expect(payload.objects.map((o) => o.properties.tenant_id)).toEqual([TENANT_A, TENANT_A]);
  });
});
