import { afterEach, beforeEach, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import { streamAnswer } from "../../src/application/chat/pipeline/answer-stage";
import { getMessages } from "../../src/domain/locales";
import { TurnStopped } from "../../src/application/chat/turn-stop";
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

it("names the endpoint that refused the connection when the provider is unreachable", async () => {
  const { service } = makeService({ getTenantCollections: async () => [] });
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    if (!body.includes('"stream":true')) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
      });
    }
    urls.push(String(input));
    throw new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?");
  }) as typeof fetch;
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
  const text = String(payloadOf(err ?? {}).text);
  // The transport message alone ("unable to connect") names no endpoint, so
  // there is no way to tell which door or provider is at fault.
  expect(urls.length).toBeGreaterThan(0);
  expect(text).toContain(urls[0] ?? "");
  expect(text).toMatch(/refused the connection/i);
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

/** The turn's request, as every test here sends it. */
const REQUEST = {
  user_id: "guest-fp",
  conversation_id: "c",
  query_id: "q",
  query: "hello",
  collection_names: [],
  tree_index: 0,
  locale: "en",
};

it("keeps the partial answer and completes the turn when the reader stops it", async () => {
  const { service } = makeService({ getTenantCollections: async () => [] });
  const turn = new AbortController();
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
  // The stop is pressed the moment the first chunk is on screen. It has to
  // reach the fetch itself: waiting for the stream to end is waiting for a
  // stall that, by construction, never ends. Only answer chunks count — the
  // reasoning panel's lines arrive as `text` frames too.
  const send = (msg: object) => {
    rec.send(msg);
    const frame = msg as Record<string, unknown>;
    const payload = payloadOf(frame);
    if (payload.type === "response" && chunkText(frame).length > 0 && !turn.signal.aborted) {
      turn.abort(new TurnStopped());
    }
  };

  await runChatTurn({
    ws: WS,
    send,
    data: REQUEST,
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
    signal: turn.signal,
  });

  const text = answerChunks(rec).map(chunkText).join("");
  // The stop lands on the first chunk, so only that chunk was written.
  expect(text).toContain("Partial");
  expect(text).toContain("stopped before it finished");
  expect(rec.types()).toContain("text/end");
  expect(rec.types()).toContain("completed");
  // A stop is not a failure: the answer stands, with a note saying it is short.
  expect(rec.types()).not.toContain("error");
  expect(rec.types()).not.toContain("stopped");
});

it("ends a stop with no answer as a stopped card, not a timeout error", async () => {
  const { service } = makeService({ getTenantCollections: async () => [] });
  const turn = new AbortController();
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (String(init?.body ?? "").includes('"stream":true')) {
      turn.abort(new TurnStopped());
      // What a real fetch does with a signal that is already aborted.
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
    });
  }) as typeof fetch;
  restore = () => {
    globalThis.fetch = original;
  };

  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: REQUEST,
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
    signal: turn.signal,
  });

  const card = rec.frames.find((f) => f.type === "stopped");
  expect(card).toBeDefined();
  expect(String(payloadOf(card ?? {}).text)).toContain("stopped before it finished");
  expect(rec.types()).toContain("completed");
  expect(rec.types()).not.toContain("error");
  expect(rec.types()).not.toContain("text/end");
});

it("streams a deterministic answer verbatim, with the failure note after it", async () => {
  const rec = frameRecorder();
  const result = await streamAnswer({
    emit: rec.send,
    userId: "u",
    conversationId: "c",
    queryId: "q",
    query: "list the quotations",
    systemMessage: "sys",
    conversationHistory: [],
    locale: "en",
    decision: { tool: "silkode", reasoning: "", fallback: false },
    complexEndpoint: { url: "http://x", apiKey: "k", model: "m", provider: "openai" },
    messages: getMessages("en"),
    envRecords: [],
    deterministicAnswer: 'Counter\n\n```display_payload\n{"type":"table"}\n```',
    failures: [{ tool: "query", error: "search down", recovered: true }],
  });

  expect(result.completed).toBe(true);
  const text = answerChunks(rec).map(chunkText).join("");
  const fenceAt = text.indexOf("display_payload");
  const noteAt = text.indexOf("⚠️");
  expect(fenceAt).toBeGreaterThanOrEqual(0);
  // The rendering stands alone; the failure banner comes last.
  expect(noteAt).toBeGreaterThan(fenceAt);
  if (result.completed) expect(result.fullResponse).toContain("display_payload");
});
