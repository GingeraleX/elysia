/**
 * traversal-budget.test.ts — `tree_timeout` bounds the walk, and only the walk.
 *
 * The setting was inert: the tenant could save a number and nothing read it.
 * What it bounds is the traversal — the router's decisions and the tools they
 * choose — because that is where a hung retrieval genuinely should be cut. The
 * answer stream is outside it on purpose: a single wall-clock deadline over the
 * whole turn is a regression this app already fixed once, when
 * `AbortSignal.timeout(60_000)` killed long answers mid-stream at 60 s.
 *
 * Two things the reader must be able to tell apart, which is why the deadline
 * carries its own abort reason: a walk that ran out of time is a fault they
 * should be told about (`tree_timeout_error`), while a stop is something they
 * asked for (`stopped`). Both end the turn with `completed`, the only frame that
 * frees the composer.
 */

import { describe, expect, it } from "bun:test";
import {
  armTraversalBudget,
  TreeTimeout,
} from "../../src/application/chat/pipeline/traversal-budget";
import { TurnStopped } from "../../src/application/chat/turn-stop";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  sseBody,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers() } } };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The sentence only the routing prompt carries. */
const ROUTING_MARKER = "You are a routing agent for an AI assistant.";

describe("arming the walk's deadline", () => {
  it("expires after the budget, and says that it did", async () => {
    const budget = armTraversalBudget(20);
    try {
      expect(budget.expired()).toBe(false);
      await sleep(60);
      expect(budget.expired()).toBe(true);
      expect(budget.signal.aborted).toBe(true);
      expect(budget.signal.reason).toBeInstanceOf(TreeTimeout);
    } finally {
      budget.dispose();
    }
  });

  it("carries the reader's stop through without calling it an expiry", async () => {
    const turn = new AbortController();
    const budget = armTraversalBudget(5_000, turn.signal);
    try {
      turn.abort(new TurnStopped());
      expect(budget.signal.aborted).toBe(true);
      expect(budget.signal.reason).toBeInstanceOf(TurnStopped);
      expect(budget.expired()).toBe(false);
    } finally {
      budget.dispose();
    }
  });

  it("is already aborted when the turn it belongs to was stopped", () => {
    const turn = new AbortController();
    turn.abort(new TurnStopped());
    const budget = armTraversalBudget(5_000, turn.signal);
    try {
      expect(budget.signal.aborted).toBe(true);
      expect(budget.expired()).toBe(false);
    } finally {
      budget.dispose();
    }
  });

  it("does not expire after the walk is over", async () => {
    // The answer follows the walk. A deadline left armed would fire during it
    // and abort a turn that had already finished traversing.
    const budget = armTraversalBudget(20);
    budget.dispose();
    await sleep(60);
    expect(budget.expired()).toBe(false);
    expect(budget.signal.aborted).toBe(false);
  });
});

/** A tenant whose saved walk budget is `treeTimeout` ms. */
function tenant(treeTimeout: number) {
  return makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Corpus", name: "Corpus" }],
    getTenantConfigs: async () => [{ uuid: "cfg-1", is_default: true }],
    getTenantConfig: async () => ({
      backend: defaultBackendConfig("cfg-1"),
      frontend: defaultFrontendConfig({ tree_timeout: treeTimeout }),
    }),
  });
}

/**
 * A router that never answers, and an answer that streams at once.
 *
 * The hang is keyed on the routing prompt so the walk is what runs out of time,
 * not the answer.
 */
function hangingRouter(): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (!body.includes(ROUTING_MARKER)) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
      });
    }
    const signal = init?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = original) };
}

/** A router that answers at once, and an answer dripped over `pieceMs` a piece. */
function drippingAnswer(pieces: string[], pieceMs: number): { restore: () => void } {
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

/** A router that takes `delayMs` to decide, and an answer that streams at once. */
function slowRouter(delayMs: number): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"stream":true')) {
      return new Response(sseBody(["an answer"]), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (body.includes(ROUTING_MARKER)) await sleep(delayMs);
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ tool: "text_response" }) } }],
    });
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = original) };
}

/** One turn under the given tenant, with whatever fetch is installed. */
async function turn(treeTimeout: number): Promise<ReturnType<typeof frameRecorder>> {
  const unmute = muteLogs();
  const { service } = tenant(treeTimeout);
  const rec = frameRecorder();
  try {
    await runChatTurn({
      ws: WS,
      send: rec.send,
      data: {
        user_id: "u-1",
        conversation_id: "c",
        query_id: "q",
        query: "Explain how the renewal grace period works",
        collection_names: ["Corpus"],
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

describe("the walk's deadline on a real turn", () => {
  it("ends a walk that outruns the tenant's budget, and tells the reader why", async () => {
    const stub = hangingRouter();
    try {
      // A budget inside the range the backend accepts: a saved value below the
      // minimum is not honoured (see resolveTreeTimeoutMs), so a tighter one
      // would be replaced by the deployment default and never expire.
      const rec = await turn(1_000);
      expect(rec.types()).toContain("tree_timeout_error");
      expect(rec.types()).toContain("completed");
      expect(rec.types()).not.toContain("error");
      const card = rec.frames.find((f) => f.type === "tree_timeout_error");
      expect(String((card?.payload as { text?: string })?.text ?? "").length).toBeGreaterThan(0);
    } finally {
      stub.restore();
    }
  });

  it("reads the tenant's saved budget, not a number of its own", async () => {
    // The same 1500 ms walk, under two saved budgets. A hardcoded deadline would
    // treat them identically; only the tenant's value tells them apart.
    const slow = slowRouter(1_500);
    try {
      const tight = await turn(1_000);
      expect(tight.types()).toContain("tree_timeout_error");
    } finally {
      slow.restore();
    }
    const generous = slowRouter(1_500);
    try {
      const allowed = await turn(5_000);
      expect(allowed.types()).not.toContain("tree_timeout_error");
      expect(allowed.types()).toContain("text/end");
    } finally {
      generous.restore();
    }
  });

  it("leaves a walk that finishes inside the budget alone", async () => {
    const stub = drippingAnswer(["an ", "answer"], 5);
    try {
      const rec = await turn(5_000);
      expect(rec.types()).not.toContain("tree_timeout_error");
      expect(rec.types()).toContain("text/end");
    } finally {
      stub.restore();
    }
  });

  it("does not cut the answer that follows the walk", async () => {
    // Trap 1: the budget is the traversal's, not the turn's. Five pieces at
    // 40 ms is 200 ms of answer against a 1000 ms walk budget.
    const stub = drippingAnswer(["one ", "two ", "three ", "four ", "five"], 40);
    try {
      const rec = await turn(1_000);
      const text = rec.frames
        .filter((f) => f.type === "text" && f.stream_end !== true)
        .map(chunkText)
        .join("");
      expect(text).toContain("five");
      expect(rec.types()).toContain("text/end");
      expect(rec.types()).not.toContain("tree_timeout_error");
    } finally {
      stub.restore();
    }
  });
});
