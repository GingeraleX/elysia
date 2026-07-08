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

async function retrieveTurn() {
  const { service, calls } = makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Docs", name: "Docs" }],
    // The structured retrieval searches now: it asks the database for the records
    // the shape named, rather than dumping the first page of every collection.
    searchCollection: async () => ({
      items: [{ content: "Alpha record", collection: "Docs" }],
    }),
  });
  const model = stubModel(["Here is the summary."], {
    tool: "retrieve_structured",
    reasoning: "table",
  });
  restore = model.restore;
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query: "show me a table",
      collection_names: ["Docs"],
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
  });
  return { rec, model, calls };
}

it("emits the tool -> leaf hop without reset, before the answer", async () => {
  const { rec } = await retrieveTurn();
  const types = rec.types();
  const edges = rec.frames.filter((f) => f.type === "edge").map((f) => payloadOf(f));
  expect(edges.length).toBeGreaterThanOrEqual(2);
  const hop = edges[1] ?? {};
  expect(hop.from).toBe("retrieve_structured");
  expect(hop.to).toBe("retrieve_structured_text_response");
  expect(hop.reset_tree).toBe(false);
  expect(types.lastIndexOf("edge")).toBeLessThan(types.findIndex((t) => t === "text/end"));
});

it("passes the retrieved record to the model", async () => {
  const { model } = await retrieveTurn();
  const answerCall = model.bodies.find((b) => b.includes('"stream":true')) ?? "";
  expect(answerCall).toContain("Alpha record");
});

it("emits view_environment from the tool outcome, after the tool edge", async () => {
  const { rec } = await retrieveTurn();
  const frames = rec.frames;
  const edgeTo = (tool: string) =>
    frames.findIndex((f) => f.type === "edge" && payloadOf(f).to === tool);
  const edgeFrom = (tool: string) =>
    frames.findIndex((f) => f.type === "edge" && payloadOf(f).from === tool);
  // The edge that *begins* the hop comes first, the edge that closes it comes
  // after the tool spoke: what the tool found sits between the two.
  const viewAt = frames.findIndex((f) => f.type === "view_environment");
  expect(viewAt).toBeGreaterThan(edgeTo("retrieve_structured"));
  expect(viewAt).toBeLessThan(edgeFrom("retrieve_structured"));
  const view = frames.find((f) => f.type === "view_environment") ?? {};
  const payload = payloadOf(view);
  expect(Array.isArray(payload.metadata_keys)).toBe(true);
});
