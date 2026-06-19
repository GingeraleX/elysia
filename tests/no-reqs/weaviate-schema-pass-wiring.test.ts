/**
 * The schema pass is its own module now, and this is the test that says so.
 *
 * `schema-initialization.test.ts` drives `service.initializeSchema()` end to
 * end, so it would stay green if the class quietly re-implemented the pass
 * inline. This file replaces the module with a spy: the spy being called once
 * is the whole assertion.
 */
import { describe, expect, it, mock } from "bun:test";

let passes = 0;

void mock.module("../../src/infrastructure/weaviate/schema-pass", () => ({
  initializeSchema: async () => {
    passes += 1;
  },
  needsTokenizationFix: () => false,
}));

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => ({}),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

describe("WeaviateService.initializeSchema", () => {
  it("delegates to the schema-pass module", async () => {
    const service = new WeaviateService("http://weaviate.test:8080");

    await service.initializeSchema();

    expect(passes).toBe(1);
  });
});
