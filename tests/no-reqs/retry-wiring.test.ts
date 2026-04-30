/**
 * The retry policy is a module now, and this is the test that says so.
 *
 * `retry.test.ts` exercises the module directly, so it would stay green if the
 * service quietly kept its own copy of the loop. Here the module is replaced by
 * a spy: the class must route its ports' retry calls through it, with the same
 * default attempt budget.
 *
 * The call goes through a collection-repository method on purpose — that
 * repository is real in every test file, so this case cannot be answered by a
 * mock another file registered (bun shares module mocks across files).
 */
import { describe, expect, it, mock } from "bun:test";

interface Options {
  maxRetries?: number;
}

const calls: Options[] = [];

void mock.module("../../src/infrastructure/weaviate/retry", () => ({
  classifyRetry: () => null,
  withRetry: async (_operation: unknown, options: Options = {}) => {
    calls.push(options);
    return null;
  },
}));

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => ({}),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

describe("WeaviateService retry", () => {
  it("routes the repositories' retries through the policy module", async () => {
    const service = new WeaviateService("http://weaviate.test:8080");

    expect(await service.getCollectionRegistryEntry("Docs")).toBeNull();

    expect(calls).toEqual([{ maxRetries: 3 }]);
  });
});
