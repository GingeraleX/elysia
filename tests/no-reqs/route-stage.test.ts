import { afterEach, beforeEach, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  payloadOf,
  stubModel,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers() } } };
let unmute: () => void = () => {};
let restore: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  unmute();
  restore();
});

async function run(query: string, collections: string[], tool = "retrieve_structured") {
  const { service } = makeService({
    getTenantCollections: async () =>
      collections.map((n) => ({ weaviate_collection_name: n, name: n })),
    getPaginatedCollectionData: async () => ({ properties: {}, items: [] }),
  });
  const model = stubModel(["ok"], { tool, reasoning: "routed by the test" });
  restore = model.restore;
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query,
      collection_names: collections,
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
  });
  return rec;
}

it("routes to the table tool and emits the graph before the root edge", async () => {
  const rec = await run("show me a table of records", ["Docs"]);
  const types = rec.types();
  const graphAt = types.indexOf("graph");
  const edgeAt = types.indexOf("edge");
  expect(graphAt).toBeGreaterThanOrEqual(0);
  expect(edgeAt).toBeGreaterThan(graphAt);

  const edge = payloadOf(rec.frames[edgeAt] ?? {});
  expect(edge.from).toBe("root");
  expect(edge.to).toBe("retrieve_structured");
  expect(edge.reset_tree).toBe(true);
  expect(edge.tree_index).toBe(0);
});

it("routes to text_response when the tenant has no collections", async () => {
  const rec = await run("what can you do", [], "text_response");
  const edge = payloadOf(rec.frames[rec.types().indexOf("edge")] ?? {});
  expect(edge.to).toBe("text_response");
});

it("only ever emits one graph per turn, whatever the route", async () => {
  const rec = await run("how many records are there", ["Docs"], "aggregate");
  expect(rec.types().filter((t) => t === "graph")).toHaveLength(1);
});
