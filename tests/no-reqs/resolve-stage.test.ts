import { describe, expect, it } from "bun:test";
import { resolveTurn } from "../../src/application/chat/pipeline/resolve-stage";
import { frameRecorder, makeQuotaStore, makeService, noAccount } from "./support/chat-turn-harness";

const base = {
  ws: { data: { request: { headers: new Headers() } } },
  userId: "guest-fp",
  conversationId: "c-1",
  queryId: "q-1",
  query: "Acme Corp revenue",
  locale: "en",
  quotaStore: makeQuotaStore(1),
  accountStatus: noAccount,
};

describe("resolve stage", () => {
  it("falls back to every visible collection when none of the requested ones exist", async () => {
    const { service } = makeService({
      getTenantCollections: async () => [
        { weaviate_collection_name: "Alpha", name: "Alpha" },
        { weaviate_collection_name: "Beta", name: "Beta" },
      ],
    });
    const rec = frameRecorder();
    const result = await resolveTurn({
      ...base,
      service,
      emit: rec.send,
      requestedCollections: ["Gone"],
    });
    expect(result.admitted).toBe(true);
    if (result.admitted) expect(result.collectionNames).toEqual(["Alpha", "Beta"]);
  });

  it("keeps the requested collection when it is visible", async () => {
    const { service } = makeService({
      getTenantCollections: async () => [
        { weaviate_collection_name: "Alpha", name: "Alpha" },
        { weaviate_collection_name: "Beta", name: "Beta" },
      ],
    });
    const rec = frameRecorder();
    const result = await resolveTurn({
      ...base,
      service,
      emit: rec.send,
      requestedCollections: ["Beta"],
    });
    if (result.admitted) expect(result.collectionNames).toEqual(["Beta"]);
  });

  it("emits status then NER, with spans for the question", async () => {
    const { service } = makeService({ getTenantCollections: async () => [] });
    const rec = frameRecorder();
    await resolveTurn({ ...base, service, emit: rec.send, requestedCollections: [] });

    expect(rec.types()).toEqual(["status", "ner"]);
    const ner = rec.frames[1] ?? {};
    const payload = ner.payload as { entity_spans?: unknown; noun_spans?: unknown };
    expect(Array.isArray(payload.entity_spans)).toBe(true);
    expect((payload.entity_spans as unknown[]).length).toBeGreaterThan(0);
  });

  it("refuses without emitting status when the quota is exhausted", async () => {
    const { service } = makeService({ getTenantCollections: async () => [] });
    const rec = frameRecorder();
    const result = await resolveTurn({
      ...base,
      service,
      emit: rec.send,
      requestedCollections: [],
      quotaStore: makeQuotaStore(999),
    });
    expect(result.admitted).toBe(false);
    expect(rec.types()).toEqual(["error"]);
  });

  it("names the quota it refused the turn by", async () => {
    // The refusal carries the quota as data, not only as a sentence: the dialog
    // that offers the way forward has to show which limit was reached, how
    // big it is and when it rolls over, and a reader cannot act on a quota
    // they are only told about.
    const { service } = makeService({ getTenantCollections: async () => [] });
    const rec = frameRecorder();
    await resolveTurn({
      ...base,
      service,
      emit: rec.send,
      requestedCollections: [],
      quotaStore: makeQuotaStore(999),
    });

    const frame = rec.frames[0] ?? {};
    const payload = frame.payload as { error?: unknown; quota?: unknown };
    expect(payload.error).toBe("guest_limit_reached");
    expect(payload.quota).toEqual({
      limit: 50,
      resets_at: expect.any(String),
      scope: "device",
    });
  });
});
