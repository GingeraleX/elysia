/**
 * The two Weaviate classes the service writes itself.
 *
 * Everything else about a collection goes through CollectionRepository, but the
 * Analysis row (what a collection contains) and the UploadSession row (a file
 * being imported into one) are inserted directly. Both are write-once records
 * with formatting rules that are easy to lose in a move: the JSON-serialised
 * payload fields and the session's seven-day expiry.
 *
 * Characterisation: written and run GREEN against WeaviateService before the
 * store was extracted.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { defined } from "../support/narrow";

interface Insert {
  name: string;
  properties: Record<string, unknown>;
}

let inserts: Insert[];

function makeClient() {
  return {
    collections: {
      get: (name: string) => ({
        data: {
          insert: async (object: { properties: Record<string, unknown> }) => {
            inserts.push({ name, properties: object.properties });
            return "new-uuid";
          },
        },
      }),
    },
  };
}

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => makeClient(),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

const service = (): InstanceType<typeof WeaviateService> =>
  new WeaviateService("http://weaviate.test:8080");

beforeEach(() => {
  inserts = [];
});

describe("storeAnalysis", () => {
  it("writes the Analysis row with its payload fields serialised", async () => {
    const before = Date.now();

    await service().storeAnalysis({
      id: "a1",
      collection_id: "c1",
      tenant_id: "t1",
      field_metadata: { title: "text" },
      summary: "one field",
      sample_records: [{ title: "x" }],
      field_count: 1,
      field_display_types: { title: "string" },
    });

    expect(inserts).toHaveLength(1);
    expect(defined(inserts[0]).name).toBe("Analysis");
    const row = defined(inserts[0]).properties;
    expect(row.uuid).toBe("a1");
    expect(row.collection_id).toBe("c1");
    expect(row.tenant_id).toBe("t1");
    expect(row.field_metadata).toBe('{"title":"text"}');
    expect(row.field_display_types).toBe('{"title":"string"}');
    expect(row.sample_records).toBe('[{"title":"x"}]');
    expect(row.summary).toBe("one field");
    expect(row.field_count).toBe(1);
    expect(Math.abs(Date.parse(String(row.analyzed_at)) - before)).toBeLessThan(5000);
  });

  it("defaults the display types to an empty object", async () => {
    await service().storeAnalysis({
      id: "a1",
      collection_id: "c1",
      tenant_id: "t1",
      field_metadata: {},
      summary: "",
      sample_records: [],
      field_count: 0,
    });

    expect(defined(inserts[0]).properties.field_display_types).toBe("{}");
  });
});

describe("createUploadSession", () => {
  it("records the upload as pending with a seven-day expiry", async () => {
    await service().createUploadSession({
      id: "s1",
      tenant_id: "t1",
      user_id: "u1",
      file_name: "a.csv",
      file_path: "/tmp/a.csv",
      file_size: 12,
      collection_name: "Docs",
    });

    expect(defined(inserts[0]).name).toBe("UploadSession");
    const row = defined(inserts[0]).properties;
    expect(row.uuid).toBe("s1");
    expect(row.tenant_id).toBe("t1");
    expect(row.user_id).toBe("u1");
    expect(row.file_name).toBe("a.csv");
    expect(row.file_path).toBe("/tmp/a.csv");
    expect(row.file_size).toBe(12);
    expect(row.collection_name).toBe("Docs");
    expect(row.status).toBe("pending");

    const created = Date.parse(String(row.created_at));
    const expires = Date.parse(String(row.expires_at));
    const day = 24 * 60 * 60 * 1000;
    expect(expires - created).toBeGreaterThanOrEqual(6 * day);
    expect(expires - created).toBeLessThanOrEqual(8 * day);
  });
});
