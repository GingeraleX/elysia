/**
 * summarise-stage.test.ts — the summary of the retrieved records.
 *
 * Upstream hangs a `SummariseItems` node off the query node: the records the
 * query brought back are summarised, and the summary is what the answer reads.
 * Enviria had no such step — the answer read the records themselves — so the
 * summary was neither a step of the trace nor something a preset could turn
 * off.
 *
 * Four properties, each of which has a way of going wrong:
 *
 *  - the summary is built from the records the walk retrieved, and not from the
 *    question the reader asked. A summary of the question says nothing about the
 *    documents, and a summariser that was handed the question instead of the
 *    records would look exactly the same from the outside;
 *  - the summary is a step of the trace in its own right, beside the answer.
 *    Folded into the answer, it is invisible to a reader of the trace;
 *  - a preset can turn it off;
 *  - the records are still there: the summary adds to them, it does not replace
 *    them, so the answer can still cite the documents it was written from.
 *
 * The turn is driven through the real orchestrator, because the property is
 * about the turn and not about a function: what the summary is made of, what
 * the trace says, and what the answer model reads are three different places.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import type { PresetLookup } from "../../src/application/presets/preset-resolver";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../src/domain/config/defaults";
import { fetchStub } from "./support/fetch-stub";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noPresets,
  sseBody,
} from "./support/chat-turn-harness";

/**
 * What the summariser's own instruction says.
 *
 * The stub tells the calls apart by it: the summariser is the only one asked
 * for a summary of the documents, so the marker says which request is which.
 */
const SUMMARISE_MARKER = "Summarise the retrieved documents";

/** The document the walk retrieves, and the price it states. */
const RECORD_TITLE = "Price list";
const RECORD_BODY = "The deluxe costs 42.";

/** The question the reader asks. The summary must not be made of it. */
const QUESTION = "how much is the deluxe?";

/** What the summariser writes about the records. */
const SUMMARY = "The price list says the deluxe costs 42.";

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
 * A model that answers three different ways, depending on what was asked.
 *
 * The answer streams, the summariser answers with one JSON field, and the
 * router answers with a decision — the query tool, which is the one that
 * retrieves the documents the summary is made of.
 */
function stubModel(): Stub {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = fetchStub(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    bodies.push(body);
    if (body.includes('"stream":true')) {
      return new Response(sseBody([`${RECORD_BODY}`]), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (body.includes(SUMMARISE_MARKER)) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ summary: SUMMARY }) } }],
      });
    }
    // The router: the tool that retrieves. Every other call — the shape of the
    // search, the title — reads an answer it does not understand and degrades
    // from it, which is what happens with a model that answers nothing useful.
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ tool: "query", reasoning: "a price" }) } }],
    });
  });
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** The bodies of the calls that asked for the summary. */
function summariseBodies(stub: Stub): string[] {
  return stub.bodies.filter((body) => body.includes(SUMMARISE_MARKER));
}

/** The body of the call that streamed the answer. */
function answerBody(stub: Stub): string {
  return stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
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

/** The steps of a persisted trace, in the order they happened. */
function stepsOf(trace: Record<string, unknown>): Record<string, unknown>[] {
  const steps = trace.steps;
  return Array.isArray(steps) ? (steps as Record<string, unknown>[]) : [];
}

/** The step of a kind in a persisted trace. */
function stepOf(trace: Record<string, unknown>, kind: string): Record<string, unknown> | undefined {
  return stepsOf(trace).find((step) => step.kind === kind);
}

/**
 * A preset that turns the summary off.
 *
 * The graph is the smallest one a walk can take: the root, the query tool and
 * the leaf the turn answers on. The switch is in the options, because the
 * summary is a step of the turn rather than of one node.
 */
const presetTurningSummaryOff: PresetLookup = {
  getPreset: async () => ({
    id: "p-1",
    tenant_id: "tenant-1",
    name: "No summary",
    // The tenant's default: a guest may only select that one.
    is_default: true,
    graph: {
      nodes: {
        root: {
          id: "root",
          name: "Root",
          description: null,
          instruction: null,
          is_branch: true,
          is_root: true,
        },
        query: {
          id: "query",
          name: "Query",
          description: null,
          instruction: null,
          is_branch: true,
          is_root: false,
        },
        query_text_response: {
          id: "query_text_response",
          name: "Query answer",
          description: null,
          instruction: null,
          is_branch: false,
          is_root: false,
        },
      },
      edges: [
        ["root", "query"],
        ["query", "query_text_response"],
      ],
      options: { summarise: false },
    },
    author_id: "u-1",
    schema_version: 1,
    created_at: "",
    updated_at: "",
  }),
};

/** One turn, with a document to retrieve. */
async function turn(options: { preset?: PresetLookup } = {}) {
  const { service, calls } = makeService({
    getTenantCollections: async () => [{ name: "Docs", weaviate_collection_name: "Docs" }],
    searchCollection: async () => ({
      items: [{ title: RECORD_TITLE, content: RECORD_BODY }],
    }),
    getTenantConfigs: async () => [{ uuid: "cfg-1", is_default: true }],
    getTenantConfig: async () => ({
      backend: defaultBackendConfig("cfg-1", {
        settings: defaultSettings({ API_KEYS: { arcanode_api_key: "test-key" } }),
      }),
      frontend: defaultFrontendConfig(),
    }),
  });
  const stub = stubModel();
  restore = stub.restore;
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "u-1",
      conversation_id: "c",
      query_id: "q",
      query: QUESTION,
      collection_names: ["Docs"],
      tree_index: 0,
      locale: "en",
      ...(options.preset ? { preset_id: "p-1" } : {}),
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: async () => ({ id: "u-1", status: "APPROVED" }),
    presetLookup: options.preset ?? noPresets,
    // No model download in a turn test: the search falls back to the words.
    embedQuery: async () => undefined,
  });
  return { rec, calls, stub };
}

describe("the summary of the retrieved records", () => {
  it("is built from the retrieved records", async () => {
    const { stub } = await turn();

    // One call, and it is the summariser's.
    const calls = summariseBodies(stub);
    expect(calls).toHaveLength(1);
    const body = calls[0] ?? "";

    // The summariser was handed the document…
    expect(body).toContain(RECORD_BODY);
    expect(body).toContain(RECORD_TITLE);
    // …and not the question the reader asked.
    expect(body).not.toContain(QUESTION);

    // And the answer model reads the summary.
    expect(answerBody(stub)).toContain(SUMMARY);
  });

  it("is a separate trace step", async () => {
    const { calls } = await turn();

    const trace = persistedTrace(calls.saved);
    const summarise = stepOf(trace, "summarise");
    expect(summarise).toBeDefined();
    expect(Number(summarise?.response_chars)).toBeGreaterThan(0);

    // It is a step of its own, and it happened before the answer.
    const answer = stepOf(trace, "answer");
    expect(answer).toBeDefined();
    expect(summarise).not.toBe(answer);
    const steps = stepsOf(trace);
    expect(steps.indexOf(summarise as Record<string, unknown>)).toBeLessThan(
      steps.indexOf(answer as Record<string, unknown>),
    );
  });

  it("can be turned off by the preset", async () => {
    const { calls, stub } = await turn({ preset: presetTurningSummaryOff });

    // No summariser was asked…
    expect(summariseBodies(stub)).toHaveLength(0);
    // …and the trace says nothing about a summary.
    expect(stepOf(persistedTrace(calls.saved), "summarise")).toBeUndefined();
    // The answer was written without it.
    expect(answerBody(stub)).not.toContain(SUMMARY);
  });

  it("leaves the sources cited", async () => {
    const { calls, stub } = await turn();

    // The retrieval still names the document it found…
    const retrieve = stepOf(persistedTrace(calls.saved), "retrieve");
    const retrieved = retrieve?.retrieved as { sources?: { title: string }[] } | undefined;
    expect(retrieved?.sources?.map((source) => source.title)).toContain(RECORD_TITLE);

    // …and the records are still in the prompt the answer read: the summary
    // adds to them, it does not replace them.
    expect(answerBody(stub)).toContain(RECORD_BODY);
  });
});
