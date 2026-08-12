/**
 * deployment-timeouts.test.ts — the deployment's model deadline, and what it must not touch.
 *
 * `apiTimeout` was inert: the seed carried it, the owner panel advertised it,
 * and nothing read it. Meanwhile the cloud re-ranker called out with no deadline
 * at all, so a gateway that accepted the connection and never answered held the
 * turn forever.
 *
 * Making it real is dangerous in one specific way, and these cases exist to hold
 * that line. A blanket deadline inside the one transport would compose with the
 * answer stage's own signal and put a guillotine on every long answer — the exact
 * bug `answer-stage.ts` records having already fixed once, when a single
 * `AbortSignal.timeout(60_000)` killed answers mid-stream at 60 s. So the setting
 * is a **fallback, never an override**:
 *
 *   - a call with its own `timeoutMs` keeps it;
 *   - a call that owns its signal owns its deadline policy too (the answer stage
 *     re-arms between chunks, and a wall-clock cap would undo that);
 *   - only a call with neither gains the deployment's.
 *
 * The re-ranker is the case that proves the rule is not enough on its own: since
 * the stop button landed it carries the turn's signal, so it is exempt from the
 * fallback and needs a deadline of its own.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { callModel, ModelCallError } from "../../src/application/llm/call-model";
import { createCloudReranker } from "../../src/application/reranking/cloud-reranker";
import { TurnStopped } from "../../src/application/chat/turn-stop";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  systemConfigStore,
  peekApiTimeout,
} from "../../src/presentation/routes/system-config-seed";
import type { ModelEndpoint } from "../../src/domain/inference/model-registry";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
} from "./support/chat-turn-harness";

const EP: ModelEndpoint = {
  url: "http://reranker.test/v1/rerank",
  apiKey: "sk-test",
  model: "rerank-model",
  provider: "openai",
};

const WS = { data: { request: { headers: new Headers() } } };

/** Run with the deployment's deadline set, then put it back. */
async function withApiTimeout<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const previous = systemConfigStore.get().timeouts.apiTimeout;
  systemConfigStore.update((c) => ({ ...c, timeouts: { ...c.timeouts, apiTimeout: ms } }));
  try {
    return await work();
  } finally {
    systemConfigStore.update((c) => ({ ...c, timeouts: { ...c.timeouts, apiTimeout: previous } }));
  }
}

/** A server that accepts the connection and then never answers. */
function hangingFetch(): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = original) };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A fetch that answers the router at once and drips the answer over `ms`. */
function drippingModel(pieces: string[], pieceMs: number): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (!body.includes('"stream":true')) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
      });
    }
    const encoder = new TextEncoder();
    const signal = init?.signal;
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const piece of pieces) {
            await sleep(pieceMs);
            if (signal?.aborted) {
              controller.error(signal.reason);
              return;
            }
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`,
              ),
            );
          }
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = original) };
}

/** One turn, answered by whatever fetch is installed. */
async function turn(): Promise<ReturnType<typeof frameRecorder>> {
  const unmute = muteLogs();
  const { service } = makeService({ getTenantCollections: async () => [] });
  const rec = frameRecorder();
  try {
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
  } finally {
    unmute();
  }
  return rec;
}

describe("the deployment's model deadline", () => {
  it("is read from the live store, so an owner's write changes what the calls do", async () => {
    await withApiTimeout(4321, async () => {
      expect(peekApiTimeout()).toBe(4321);
    });
  });

  it("gives a call with no deadline of its own the deployment's", async () => {
    await withApiTimeout(30, async () => {
      const stub = hangingFetch();
      try {
        const failure = await callModel({
          kind: "rerank",
          endpoint: EP,
          body: { model: "m" },
        }).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(ModelCallError);
        expect((failure as ModelCallError).aborted).toBe(true);
      } finally {
        stub.restore();
      }
    });
  });

  it("keeps the caller's own deadline rather than replacing it", async () => {
    await withApiTimeout(10_000, async () => {
      const stub = hangingFetch();
      const startedAt = Date.now();
      try {
        const failure = await callModel({
          kind: "route",
          endpoint: EP,
          body: { model: "m" },
          timeoutMs: 25,
        }).catch((err: unknown) => err);
        expect((failure as ModelCallError).aborted).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
      } finally {
        stub.restore();
      }
    });
  });

  it("leaves a call that owns its signal to its own policy", async () => {
    // The answer stage re-arms its deadline between chunks. A fallback composed
    // onto its signal would be a wall-clock cap on the whole answer.
    await withApiTimeout(30, async () => {
      const stub = hangingFetch();
      const controller = new AbortController();
      try {
        const pending = callModel({
          kind: "answer",
          endpoint: EP,
          body: { model: "m" },
          signal: controller.signal,
        }).catch((err: unknown) => err);
        const raced = await Promise.race([pending, sleep(150).then(() => "still running")]);
        expect(raced).toBe("still running");
        controller.abort(new TurnStopped());
        expect(((await pending) as ModelCallError).aborted).toBe(true);
      } finally {
        stub.restore();
      }
    });
  });

  it("bounds the cloud re-ranker, which carries the turn's signal and no deadline", async () => {
    // The one permanently-untimed call. It is exempt from the fallback because
    // it carries the turn's cancellation signal, so it needs its own.
    await withApiTimeout(30, async () => {
      const stub = hangingFetch();
      const controller = new AbortController();
      try {
        const failure = await createCloudReranker(EP, undefined, controller.signal)
          .rerank("a question", ["a document"])
          .catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(ModelCallError);
        expect((failure as ModelCallError).aborted).toBe(true);
      } finally {
        stub.restore();
      }
    });
  });
});

describe("what the deployment's deadline must not cut", () => {
  it("lets an answer stream past it, chunk by chunk", async () => {
    // Trap 1, through the new setting rather than the old one: five pieces at
    // 40 ms is 200 ms of wall clock against a 30 ms deployment deadline. The
    // answer owns its signal, so it must survive.
    await withApiTimeout(30, async () => {
      const stub = drippingModel(["one ", "two ", "three ", "four ", "five"], 40);
      try {
        const rec = await turn();
        const text = rec.frames
          .filter((f) => f.type === "text" && f.stream_end !== true)
          .map(chunkText)
          .join("");
        expect(text).toContain("five");
        expect(rec.types()).toContain("text/end");
        expect(rec.types()).not.toContain("error");
      } finally {
        stub.restore();
      }
    });
  });

  it("waits five minutes between chunks, not two", async () => {
    // A thinking model buffers its reasoning silently: `reasoning_content` is
    // never streamed, so a server that is thinking looks idle. The old 120 s
    // window cut those answers; the default is now 300 s. The armed delay is
    // read rather than waited out.
    const spy = spyOn(globalThis, "setTimeout");
    const stub = drippingModel(["thinking, then ", "an answer"], 5);
    try {
      await turn();
      const delays = spy.mock.calls
        .map((call) => call[1])
        .filter((ms): ms is number => typeof ms === "number");
      expect(delays).toContain(300_000);
      expect(delays).not.toContain(120_000);
    } finally {
      stub.restore();
      spy.mockRestore();
    }
  });
});
