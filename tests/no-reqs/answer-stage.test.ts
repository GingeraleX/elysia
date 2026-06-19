import { afterEach, beforeEach, expect, it } from "bun:test";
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
  stallingBody,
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

async function answer(pieces: string[], tool = "text_response") {
  const { service } = makeService({ getTenantCollections: async () => [] });
  const model = stubModel(pieces, { tool, reasoning: "direct" });
  restore = model.restore;
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query: "hello",
      collection_names: [],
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

const answerChunks = (rec: ReturnType<typeof frameRecorder>) =>
  rec.frames.filter(
    (f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true,
  );

it("strips a thinking block and streams only the visible answer", async () => {
  const rec = await answer(["<think>", "secret plan", "</think>", "Visible answer."]);
  const text = answerChunks(rec).map(chunkText).join("");
  expect(text).toContain("Visible answer.");
  expect(text).not.toContain("secret plan");
  expect(rec.types()).toContain("text/end");
});

it("tags every answer chunk with the turn's stream id and a monotonic index", async () => {
  const rec = await answer(["one ", "two ", "three"]);
  const chunks = answerChunks(rec);
  expect(chunks.length).toBeGreaterThan(0);
  expect(chunks.every((c) => c.stream_id === "q")).toBe(true);
  expect(chunks.map((c) => Number(c.stream_index))).toEqual(chunks.map((_, i) => i));
});

it("ends the turn with the model error when the provider fails", async () => {
  const { service } = makeService({ getTenantCollections: async () => [] });
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
    String(init?.body ?? "").includes('"stream":true')
      ? new Response("boom", { status: 500 })
      : Response.json({
          choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
        })) as typeof fetch;
  restore = () => {
    globalThis.fetch = original;
  };

  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query: "hello",
      collection_names: [],
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
  });

  const err = rec.frames.find((f) => f.type === "error");
  expect(err).toBeDefined();
  expect(String(payloadOf(err ?? {}).error)).toContain("temporarily unavailable");
  expect(rec.types()).not.toContain("text/end");
});

it("keeps the partial answer and appends the cut-short note when a stream stalls", async () => {
  const { service } = makeService({ getTenantCollections: async () => [] });
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
    String(init?.body ?? "").includes('"stream":true')
      ? new Response(stallingBody(["Partial ", "answer"], init?.signal ?? undefined), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      : Response.json({
          choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
        })) as typeof fetch;
  restore = () => {
    globalThis.fetch = original;
  };

  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query: "hello",
      collection_names: [],
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
    streamIdleTimeoutMs: 25,
  });

  const chunks = rec.frames.filter(
    (f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true,
  );
  const text = chunks.map(chunkText).join("");
  expect(text).toContain("Partial answer");
  expect(text).toContain("may be incomplete");
  expect(rec.types()).toContain("text/end");
  // The partial answer is persisted, note included.
  expect(rec.frames.some((f) => f.type === "completed")).toBe(true);
});
