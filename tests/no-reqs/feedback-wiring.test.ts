/**
 * The feedback store is a module now, and this is the test that says so.
 *
 * `feedback.test.ts` drives the store's methods through WeaviateService, so it
 * would stay green if the class quietly re-implemented them inline. This file
 * replaces the store with a spy: every method must be reached, and the class
 * must hand it the five collaborators it needs rather than reaching for them
 * itself.
 */
import { describe, expect, it, mock } from "bun:test";

interface Port {
  v3?: unknown;
  retry?: unknown;
  resolveTenantForUser?: unknown;
  loadTree?: unknown;
  loadTreeById?: unknown;
}

const calls: string[] = [];
let handed: Port | null = null;

void mock.module("../../src/infrastructure/weaviate/feedback", () => ({
  FeedbackStore: class {
    constructor(port: Port) {
      handed = port;
    }
    async saveFeedback(params: { query_id: string }) {
      calls.push(`save:${params.query_id}`);
    }
    async deleteFeedback(params: { query_id: string }) {
      calls.push(`delete:${params.query_id}`);
    }
    async deleteFeedbackForConversation(userId: string, conversationId: string) {
      calls.push(`delete-all:${userId}:${conversationId}`);
    }
    async getFeedbackMetadata(userId: string) {
      calls.push(`metadata:${userId}`);
      return { total_feedback: 0, feedback_by_value: {}, feedback_by_date: {} };
    }
    async listFeedback(opts: { tenant_id?: string | null } = {}) {
      calls.push(`list:${opts.tenant_id ?? "unscoped"}`);
      return { properties: {}, items: [], total: 0 };
    }
  },
}));

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => ({}),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

describe("WeaviateService feedback", () => {
  it("delegates every feedback method to the store and hands it a port", async () => {
    const service = new WeaviateService("http://weaviate.test:8080");

    await service.saveFeedback({
      user_id: "u1",
      conversation_id: "c1",
      query_id: "q1",
      feedback: 1,
    });
    await service.deleteFeedback({ user_id: "u1", conversation_id: "c1", query_id: "q2" });
    await service.deleteFeedbackForConversation("u1", "c1");
    await service.getFeedbackMetadata("u1");
    await service.listFeedback({ tenant_id: "t1" });

    expect(calls).toEqual(["save:q1", "delete:q2", "delete-all:u1:c1", "metadata:u1", "list:t1"]);
    expect(typeof handed?.v3).toBe("function");
    expect(typeof handed?.retry).toBe("function");
    expect(typeof handed?.resolveTenantForUser).toBe("function");
    expect(typeof handed?.loadTree).toBe("function");
    expect(typeof handed?.loadTreeById).toBe("function");
  });
});
