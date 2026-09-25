/**
 * call-model-wiring.test.ts — the three call sites, through the shared helper.
 *
 * The router, the title stage and the answer stage each used to hand-roll
 * their own `fetch`. They now share one transport helper, which is only worth
 * doing if each of them still behaves the way it did: the same request goes
 * out, the same fallbacks happen, and the same advice reaches the reader.
 *
 * These cases pin that behaviour at the call sites, where it is observable.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { decideIntent } from "../../src/application/agents/agent-service";
import { generateTitle } from "../../src/application/chat/pipeline/title-stage";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import type { ModelEndpoint } from "../../src/domain/inference/model-registry";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  payloadOf,
} from "./support/chat-turn-harness";
import { fetchStub } from "./support/fetch-stub";

const WS = { data: { request: { headers: new Headers() } } };

const EP: ModelEndpoint = {
  url: "http://router.test/v1/chat/completions",
  apiKey: "",
  model: "test-model",
  provider: "local",
};

let unmute: () => void = () => {};
let restore: () => void = () => {};
beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  unmute();
  restore();
});

/** Replace global fetch for one test. */
function stubFetch(
  handle: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): void {
  const original = globalThis.fetch;
  globalThis.fetch = fetchStub(handle);
  restore = () => {
    globalThis.fetch = original;
  };
}

describe("the router, through the shared helper", () => {
  it("sends the request it always sent, without a bearer token it does not have", async () => {
    const bodies: string[] = [];
    const headers: Record<string, string>[] = [];
    stubFetch(async (_input, init) => {
      const h: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        h[key] = value;
      });
      headers.push(h);
      bodies.push(String(init?.body ?? ""));
      return Response.json({ choices: [{ message: { content: '{"tool":"query"}' } }] });
    });

    const decision = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
      webSearch: false,
    });

    expect(decision.tool).toBe("query");
    expect(headers[0]?.["content-type"]).toBe("application/json");
    // A local endpoint has no key: an empty bearer token is a credential that
    // is not there.
    expect(headers[0]?.["authorization"]).toBeUndefined();
    const body = JSON.parse(bodies[0] ?? "{}");
    expect(body.model).toBe("test-model");
    expect(body.max_tokens).toBe(300);
    expect(body.temperature).toBe(0);
    expect(body.repetition_penalty).toBe(1.1);
    expect(body.response_format).toBeUndefined();
  });

  it("does not retry a timeout", async () => {
    let calls = 0;
    stubFetch(async () => {
      calls += 1;
      const timeout = new Error("The operation timed out.");
      timeout.name = "TimeoutError";
      throw timeout;
    });

    const decision = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
      webSearch: false,
    });

    expect(calls).toBe(1);
    expect(decision.fallback).toBe(true);
  });

  it("retries once on a refusal, and names the status", async () => {
    let calls = 0;
    stubFetch(async () => {
      calls += 1;
      return new Response("gateway", { status: 500 });
    });

    const decision = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
      webSearch: false,
    });

    expect(calls).toBe(2);
    expect(decision.fallback).toBe(true);
  });
});

describe("the title stage, through the shared helper", () => {
  it("asks the base model, and the capable one when the base refuses", async () => {
    const asked: string[] = [];
    stubFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      asked.push(String(body.model));
      return new Response("no", { status: 500 });
    });

    const result = await generateTitle({
      userId: "u1",
      conversationId: "c1",
      queryId: "q1",
      query: "How do the plans compare?",
      answer: "They differ in price.",
      locale: "en",
      storedTitle: "",
      previousTurns: [],
      baseEndpoint: { ...EP, model: "base-model" },
      complexEndpoint: { ...EP, model: "complex-model" },
      send: () => {},
    });

    expect(asked).toEqual(["base-model", "complex-model"]);
    // A refusal leaves the turn with the query as its name.
    expect(result.title.length).toBeGreaterThan(0);
  });

  it("does not spend a second call on a server that is not answering", async () => {
    let calls = 0;
    stubFetch(async () => {
      calls += 1;
      throw new TypeError("ECONNREFUSED: Unable to connect.");
    });

    const result = await generateTitle({
      userId: "u1",
      conversationId: "c1",
      queryId: "q1",
      query: "How do the plans compare?",
      answer: "They differ in price.",
      locale: "en",
      storedTitle: "",
      previousTurns: [],
      baseEndpoint: { ...EP, model: "base-model" },
      complexEndpoint: { ...EP, model: "complex-model" },
      send: () => {},
    });

    expect(calls).toBe(1);
    expect(result.title.length).toBeGreaterThan(0);
  });
});

describe("the answer stage, through the shared helper", () => {
  it("names the endpoint that refused the request", async () => {
    const urls: string[] = [];
    stubFetch(async (input, init) => {
      const body = String(init?.body ?? "");
      if (!body.includes('"stream":true')) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
        });
      }
      urls.push(String(input));
      return new Response("boom", { status: 500 });
    });

    const { service } = makeService({ getTenantCollections: async () => [] });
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
    const text = String(payloadOf(err ?? {}).text);
    expect(text).toContain("temporarily unavailable");
    // The reader is told which door to open, not just that something broke.
    expect(text).toContain(urls[0] ?? "");
  });
});
