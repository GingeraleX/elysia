/**
 * cot-summary.test.ts — the model's thinking: captured, summarised, never shipped.
 *
 * Three properties, each of which has a way of going wrong:
 *
 *  - the raw chain never leaves the server. It can hold the tenant's own
 *    documents, so it must not reach a socket frame, and only the summary may
 *    be persisted;
 *  - a captured chain becomes a short summary the trace can keep;
 *  - a provider that exposes no chain costs no extra call. A cloud turn must
 *    not pay for a summariser that has nothing to summarise.
 *
 * The flags that turn capture on are tenant settings, so the turn is driven
 * through the real orchestrator with a tenant config that carries them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../src/domain/config/defaults";
import { fetchStub } from "./support/fetch-stub";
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

/** What the summariser's system prompt says — how the stub tells the calls apart. */
const SUMMARY_MARKER = "Summarise these reasoning notes";
/** What the title stage's system prompt says. */
const TITLE_MARKER = "Name this chat";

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

interface Stub {
  /** Every request body that went out, in order. */
  bodies: string[];
  restore: () => void;
}

/**
 * A model that answers four different ways depending on what was asked.
 *
 * The answer streams, the summariser answers with one JSON field, the title
 * answers with one JSON field, and the router answers with a decision —
 * optionally wrapped in a thinking block.
 */
function stubModel(options: { pieces: string[]; summary?: string; routingChain?: string }): Stub {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  const summary = options.summary ?? "It weighed the documents and answered.";
  globalThis.fetch = fetchStub(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    bodies.push(body);
    if (body.includes('"stream":true')) {
      return new Response(sseBody(options.pieces), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (body.includes(SUMMARY_MARKER)) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ summary }) } }] });
    }
    if (body.includes(TITLE_MARKER)) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ title: "A comparison" }) } }],
      });
    }
    // The router: a decision, optionally preceded by the model's thinking.
    const decision = JSON.stringify({ tool: "text_response", reasoning: "direct" });
    const content = options.routingChain
      ? `<think>${options.routingChain}</think>${decision}`
      : decision;
    return Response.json({ choices: [{ message: { content } }] });
  });
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** The number of summary calls that went out. */
function summaryCalls(stub: Stub): number {
  return stub.bodies.filter((body) => body.includes(SUMMARY_MARKER)).length;
}

/** The assistant turn the pipeline persisted, trace and all. */
function assistantTurn(saved: unknown[][]): Record<string, unknown> {
  const tree = saved[0]?.[4];
  const turns = Array.isArray(tree) ? tree : [];
  const last = turns[turns.length - 1];
  return typeof last === "object" && last !== null ? (last as Record<string, unknown>) : {};
}

/** The trace the turn persisted. */
function persistedTrace(saved: unknown[][]): Record<string, unknown> {
  const trace = assistantTurn(saved).trace;
  return typeof trace === "object" && trace !== null ? (trace as Record<string, unknown>) : {};
}

/** The step of a kind in a persisted trace. */
function stepOf(trace: Record<string, unknown>, kind: string): Record<string, unknown> {
  const steps = Array.isArray(trace.steps) ? trace.steps : [];
  const step = steps.find((s) => typeof s === "object" && s !== null && s.kind === kind);
  return typeof step === "object" && step !== null ? (step as Record<string, unknown>) : {};
}

async function turn(
  settings: Record<string, unknown>,
  options: { pieces: string[]; collections?: string[]; routingChain?: string },
) {
  const { service, calls } = makeService({
    // The collections the tenant can see. A turn with none of them never
    // reaches the decision model — the keyword rules answer it — so the
    // router's thinking can only be captured when there is something to
    // retrieve.
    getTenantCollections: async () =>
      (options.collections ?? []).map((name) => ({ name, weaviate_collection_name: name })),
    getTenantConfigs: async () => [{ uuid: "cfg-1", is_default: true }],
    getTenantConfig: async () => ({
      backend: {
        ...defaultBackendConfig("cfg-1"),
        settings: {
          ...defaultSettings(),
          // A key of its own, so the test does not depend on the deployment's
          // environment: the turn's pre-flight refuses to answer without one.
          API_KEYS: { arcanode_api_key: "test-key" },
          ...settings,
        },
      },
      frontend: defaultFrontendConfig(),
    }),
  });
  const stub = stubModel(options);
  restore = stub.restore;
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query: "compare the two options and explain the trade-off",
      collection_names: options.collections ?? [],
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
  });
  return { rec, calls, stub };
}

describe("the answering model's thinking", () => {
  it("captures the chain, summarises it, and never puts the chain in a frame", async () => {
    const { rec, calls, stub } = await turn(
      { COMPLEX_USE_REASONING: true },
      {
        pieces: [
          "<think>",
          "the tenant document mentions a warranty",
          "</think>",
          "Visible answer.",
        ],
      },
    );

    // The chain is not in the answer the client received…
    const streamed = rec.frames
      .filter((f) => f.type === "text" && f.stream_end !== true)
      .map(chunkText)
      .join("");
    expect(streamed).toContain("Visible answer.");
    expect(streamed).not.toContain("warranty");
    // …and it is not in any frame either.
    expect(JSON.stringify(rec.frames)).not.toContain("the tenant document mentions a warranty");

    // The summary is written by one cheap call…
    expect(summaryCalls(stub)).toBe(1);

    // …and it is what the trace keeps.
    const answer = stepOf(persistedTrace(calls.saved), "answer");
    expect(answer.thinking).toBe("summarized");
    expect(String(answer.thinking_summary)).toContain("weighed the documents");
    // The chain itself is not persisted.
    expect(JSON.stringify(persistedTrace(calls.saved))).not.toContain(
      "the tenant document mentions a warranty",
    );
  });

  it("makes no summary call when the provider exposes no chain", async () => {
    // A cloud provider answers with the answer and nothing else.
    const { calls, stub } = await turn(
      { COMPLEX_USE_REASONING: true },
      { pieces: ["Plain answer."] },
    );

    expect(summaryCalls(stub)).toBe(0);
    const answer = stepOf(persistedTrace(calls.saved), "answer");
    expect(answer.thinking).toBe("unavailable");
    expect(answer.thinking_summary).toBeUndefined();
  });

  it("asks the model not to think when the tenant did not ask for it", async () => {
    const { stub } = await turn({}, { pieces: ["Plain answer."] });

    // The flag is off: the request body is the one the pipeline has always
    // sent — the model is told not to think, so no chain is produced.
    const answerBody = stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
    expect(answerBody).toContain("/no_think");

    // And the trace says nothing about thinking: the model was never asked.
    expect(summaryCalls(stub)).toBe(0);
  });

  it("lets the model think when the tenant asked for it", async () => {
    const { stub } = await turn({ COMPLEX_USE_REASONING: true }, { pieces: ["Plain answer."] });

    const answerBody = stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
    expect(answerBody).not.toContain("/no_think");
  });
});

describe("the router's thinking", () => {
  it("captures the router's chain and summarises it onto the route step", async () => {
    const { calls, stub } = await turn(
      { BASE_USE_REASONING: true },
      {
        pieces: ["Plain answer."],
        // With collections the turn reaches the decision model: without them
        // the keyword rules answer it and no model is ever asked.
        collections: ["Documents"],
        routingChain: "the question names two products, so retrieve",
      },
    );

    expect(summaryCalls(stub)).toBe(1);
    const route = stepOf(persistedTrace(calls.saved), "route");
    expect(route.thinking).toBe("summarized");
    expect(String(route.thinking_summary)).toContain("weighed the documents");
    // The chain itself never reaches the trace.
    expect(JSON.stringify(persistedTrace(calls.saved))).not.toContain(
      "the question names two products",
    );
  });

  it("captures nothing when the tenant did not ask for it", async () => {
    const { calls, stub } = await turn(
      {},
      {
        pieces: ["Plain answer."],
        collections: ["Documents"],
        routingChain: "the question names two products, so retrieve",
      },
    );

    expect(summaryCalls(stub)).toBe(0);
    const route = stepOf(persistedTrace(calls.saved), "route");
    expect(route.thinking).toBeUndefined();
  });
});
