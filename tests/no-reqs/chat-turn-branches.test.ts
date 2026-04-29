import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  payloadOf,
  stubModel,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };

let unmute: () => void = () => {};
let restoreModel: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restoreModel();
});

function turn(opts: {
  query: string;
  collectionNames?: string[];
  service?: ReturnType<typeof makeService>["service"];
  quotaStore?: ReturnType<typeof makeQuotaStore>;
}) {
  const rec = frameRecorder();
  return {
    rec,
    run: runChatTurn({
      ws: WS,
      send: rec.send,
      data: {
        user_id: "guest-fingerprint-abc",
        conversation_id: "conv-1",
        query_id: "q-1",
        query: opts.query,
        collection_names: opts.collectionNames ?? [],
        locale: "en",
      },
      weaviateService: opts.service ?? makeService().service,
      quotaStore: opts.quotaStore ?? makeQuotaStore(1),
      accountStatus: noAccount,
      presetLookup: noPresets,
      // No model download in a branch test: retrieval falls back to BM25, which
      // is what the assertions inspect anyway.
      embedQuery: async () => undefined,
    }),
  };
}

describe("chat turn branches", () => {
  it("drops collection names the caller cannot see and searches only the visible one", async () => {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubModel(["Here ", "are ", "the ", "rows."]);
    restoreModel = model.restore;

    await turn({
      query: "show me a table of records",
      collectionNames: ["Visible", "Ghost"],
      service,
    }).run;

    const touched = [...calls.paginated, ...calls.semantic].map((c) => c.collection_name);
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((n) => n === "Visible")).toBe(true);
    expect(touched).not.toContain("Ghost");
  });

  it("refuses a guest who is over the quota, before any graph is sent", async () => {
    const progress = frameRecorder();
    const { service } = makeService({ getTenantCollections: async () => [] });

    await runChatTurn({
      ws: WS,
      send: progress.send,
      data: {
        user_id: "guest-fingerprint-abc",
        conversation_id: "c",
        query_id: "q",
        query: "hello",
        collection_names: [],
        locale: "en",
      },
      weaviateService: service,
      quotaStore: makeQuotaStore(999),
      accountStatus: noAccount,
      presetLookup: noPresets,
    });

    const types = progress.types();
    expect(types).not.toContain("graph");
    const denial = progress.frames.find((f) => payloadOf(f).error === "guest_limit_reached");
    expect(denial).toBeDefined();
    expect(progress.frames[0]?.type).toBe("error");
  });

  it("answers without a tool when the tenant has no collections, in protocol order", async () => {
    const { service, calls } = makeService({ getTenantCollections: async () => [] });
    const model = stubModel(["No ", "data ", "here."]);
    restoreModel = model.restore;

    const { rec, run } = turn({ query: "what can you do", service });
    await run;

    expect(calls.paginated).toHaveLength(0);
    expect(calls.semantic).toHaveLength(0);

    const types = rec.types();
    expect(types.filter((t) => t === "graph")).toHaveLength(1);
    expect(types.indexOf("graph")).toBeLessThan(types.indexOf("edge"));
    expect(types.indexOf("edge")).toBeLessThan(types.findIndex((t) => t === "text/end"));

    const chunks = rec.frames.filter(
      (f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true,
    );
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((c) => Number(c.stream_index))).toEqual(chunks.map((_, i) => i));
    expect(chunks.map(chunkText).join("")).toContain("No data here.");
  });

  it("sends a visible fallback when the model streams nothing, and still ends the stream", async () => {
    const { service } = makeService({ getTenantCollections: async () => [] });
    const model = stubModel([]);
    restoreModel = model.restore;

    const { rec, run } = turn({ query: "what can you do", service });
    await run;

    const chunks = rec.frames.filter(
      (f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true,
    );
    expect(chunks.length).toBeGreaterThan(0);
    const last = chunkText(chunks[chunks.length - 1] ?? {});
    expect(last).toContain("wasn't able to generate a response");

    const types = rec.types();
    // The stream terminator precedes the turn's completion frame.
    expect(types).toContain("text/end");
    expect(types.indexOf("text/end")).toBeLessThan(types.indexOf("completed"));
    expect(types[types.length - 1]).toBe("completed");
  });
});
