/**
 * The tenant-config store is a module now, and this is the test that says so.
 *
 * `tenant-config.test.ts` drives the five methods through WeaviateService, so it
 * would stay green if the class quietly re-implemented them inline. This file
 * replaces the store with a spy: every method must be reached exactly once, and
 * the class must hand it a port rather than reach for the client itself.
 */
import { describe, expect, it, mock } from "bun:test";

interface Port {
  v3?: unknown;
  retry?: unknown;
}

const calls: string[] = [];
let handed: Port | null = null;

void mock.module("../../src/infrastructure/weaviate/tenant-config", () => ({
  TenantConfigStore: class {
    constructor(port: Port) {
      handed = port;
    }
    async clearDefaultConfigs(tenantId: string, exceptConfigId: string) {
      calls.push(`clear:${tenantId}:${exceptConfigId}`);
    }
    async getTenantConfigs(tenantId: string) {
      calls.push(`list:${tenantId}`);
      return [{ uuid: "cfg-1" }];
    }
    async getTenantConfig(configId: string) {
      calls.push(`get:${configId}`);
      return null;
    }
    async saveTenantConfig(config: { id: string }) {
      calls.push(`save:${config.id}`);
      return { id: "saved" };
    }
    async deleteTenantConfig(configId: string) {
      calls.push(`delete:${configId}`);
    }
  },
}));

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => ({}),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

describe("WeaviateService tenant configs", () => {
  it("delegates every method to the store and hands it a port", async () => {
    const service = new WeaviateService("http://weaviate.test:8080");

    await service.clearDefaultConfigs("t1", "cfg-2");
    expect(await service.getTenantConfigs("t1")).toEqual([{ uuid: "cfg-1" }]);
    expect(await service.getTenantConfig("cfg-1")).toBeNull();
    expect(await service.saveTenantConfig({ id: "cfg-1", tenant_id: "t1" })).toEqual({
      id: "saved",
    });
    await service.deleteTenantConfig("cfg-1");

    expect(calls).toEqual(["clear:t1:cfg-2", "list:t1", "get:cfg-1", "save:cfg-1", "delete:cfg-1"]);
    expect(typeof handed?.v3).toBe("function");
    expect(typeof handed?.retry).toBe("function");
  });
});
