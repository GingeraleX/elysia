/**
 * The collection-record writes are a module now, and this is the test that says
 * so. `collection-records.test.ts` drives them through WeaviateService, so it
 * would stay green if the class re-implemented the inserts inline.
 */
import { describe, expect, it, mock } from "bun:test";

interface Port {
  v3?: unknown;
}

const calls: string[] = [];
let handed: Port | null = null;

void mock.module("../../src/infrastructure/weaviate/collection-records", () => ({
  CollectionRecordsStore: class {
    constructor(port: Port) {
      handed = port;
    }
    async storeAnalysis(analysis: { id: string }) {
      calls.push(`analysis:${analysis.id}`);
    }
    async createUploadSession(session: { id: string }) {
      calls.push(`session:${session.id}`);
    }
  },
}));

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => ({}),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

describe("WeaviateService collection records", () => {
  it("delegates both writes to the store and hands it a client port", async () => {
    const service = new WeaviateService("http://weaviate.test:8080");

    await service.storeAnalysis({
      id: "a1",
      collection_id: "c1",
      tenant_id: "t1",
      field_metadata: {},
      summary: "",
      sample_records: [],
      field_count: 0,
    });
    await service.createUploadSession({
      id: "s1",
      tenant_id: "t1",
      user_id: "u1",
      file_name: "a.csv",
      file_path: "/tmp/a.csv",
      file_size: 1,
      collection_name: "Docs",
    });

    expect(calls).toEqual(["analysis:a1", "session:s1"]);
    expect(typeof handed?.v3).toBe("function");
  });
});
