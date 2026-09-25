/**
 * chatTurnProtocol.test.ts — the flow-view socket protocol, end to end.
 *
 * Locks wire revision 2 for a whole turn without a running stack:
 * `runChatTurn` is driven with a stubbed WeaviateService, a mocked prisma (the
 * guest-quota lookup is its only use on these paths) and a `fetch` that replays
 * a canned SSE answer stream + title. Two turns are exercised:
 *
 *   - a `text_response` greeting → a single root → leaf edge (reset on it);
 *   - an `aggregate` turn        → root → tool then tool → leaf, reset only on
 *                                  the first hop.
 *
 * Asserted invariants: the graph is emitted exactly once before any edge; the
 * answer chunks stream after the edges and before `completed`; `tree_update`
 * and a nested base tree never appear; and the persisted assistant turn carries
 * `graph`/`edges`/`preset_id` as dedicated fields, never as transcript messages.
 */

import { describe, it, expect, spyOn, mock, beforeAll, afterAll } from "bun:test";

// prisma is constructed eagerly at import and requires DATABASE_URL. The guest
// quota check is the only prisma use on these paths, so stub it with an approved
// user — that skips the quota branch entirely and keeps the turn offline.
await mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: { findUnique: async () => ({ id: "u1", status: "APPROVED" }) },
  },
}));

// Imported after the prisma mock so chatTurn binds the stub, not a real client.
const { runChatTurn } = await import("../../src/application/chat/chat-turn");
import type { ChatTurnService } from "../../src/application/chat/chat-turn-port";
import type { GraphPayload, EdgePayload, TurnTrace } from "@enviria/contracts";
import { fetchStub } from "./support/fetch-stub";
import { defined } from "../support/narrow";

/** A wire message as the handler emits it — only `type`/`payload` are asserted. */
type Sent = { type: string; payload?: unknown; [key: string]: unknown };
/** A persisted turn row (plain object written to Weaviate `tree_data`). */
type Turn = Record<string, unknown>;

// isWebSearchConfigured() reads these; clearing them makes the aggregate route
// deterministic (a web-enabled deployment would send "how many" to `query`).
const SEARXNG_KEYS = ["SEARXNG_USER", "SEARXNG_PASSWORD", "SEARXNG_AUTH"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of SEARXNG_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterAll(() => {
  for (const k of SEARXNG_KEYS) {
    if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
  }
  mock.restore();
});

/** A `fetch` that replays a two-chunk SSE answer, and a JSON title otherwise. */
function streamingFetch(_input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const body =
    typeof init?.body === "string" ? (JSON.parse(init.body) as { stream?: boolean }) : {};
  if (body.stream) {
    const sse = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" there"}}]}\n\n'));
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return Promise.resolve(
      new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    );
  }
  // Title generation (askTitle) — a bare JSON contract the sanitizer accepts.
  return Promise.resolve(
    new Response(
      JSON.stringify({ choices: [{ message: { content: '{"title":"Greeting chat"}' } }] }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    ),
  );
}

/**
 * The data-layer surface a chat turn touches — the nine-method port the service
 * itself declares, not the forty-method class. Before the port existed this
 * object had to be asserted into a `WeaviateService`.
 */
function stubWeaviate(opts: {
  collections: string[];
  paginated?: Turn[];
  onSaved?: (tree: Turn[]) => void;
}): ChatTurnService {
  return {
    resolveTenantForUser: async () => "tenant-test",
    getTenantCollections: async () =>
      opts.collections.map((n) => ({ weaviate_collection_name: n, name: n })),
    getTenantConfigs: async () => [],
    // No stored config on these paths: with an empty `getTenantConfigs` the turn
    // reads mode/collections from the request, which is what each case sets.
    getTenantConfig: async () => null,
    getPaginatedCollectionData: async () => ({ properties: {}, items: opts.paginated ?? [] }),
    searchCollection: async () => ({ items: opts.paginated ?? [] }),
    aggregateCollection: async () => ({ groups: [] }),
    collectionPropertyTypes: async () => ({}),
    isChunkedCollection: async () => false,
    loadTree: async () => [],
    loadConversationMeta: async () => ({ title: "", rebuild: [] }),
    feedbackForConversation: async () => ({}),
    saveTree: async (_cid: string, _uid: string, _tid: string, _title: string, tree: Turn[]) => {
      opts.onSaved?.(tree);
    },
    listPendingWrites: async () => [],
    listDecidedWrites: async () => [],
  };
}

/** Run one turn and capture every wire message it emits. */
async function run(
  data: Record<string, unknown>,
  weaviateService: ChatTurnService,
): Promise<Sent[]> {
  const sent: Sent[] = [];
  await runChatTurn({
    ws: { data: { request: { headers: {} } } },
    send: (m: object) => {
      sent.push(m as Sent);
    },
    data,
    weaviateService,
  });
  return sent;
}

const typesOf = (sent: Sent[]) => sent.map((m) => m.type);
const edgesOf = (sent: Sent[]) =>
  sent.filter((m) => m.type === "edge").map((m) => m.payload as EdgePayload);
/** Indices of streamed answer chunks (payload.type "response"), not thinking lines. */
const answerChunkIdxs = (sent: Sent[]) =>
  sent
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => m.type === "text" && (m.payload as { type?: string })?.type === "response")
    .map(({ i }) => i);

describe("chatTurn protocol — graph emitted once, before traversal", () => {
  it("text_response: one graph, one reset edge, answer, completed — never tree_update", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation(fetchStub(streamingFetch));
    try {
      const sent = await run(
        {
          user_id: "u1",
          conversation_id: "c1",
          query_id: "q1",
          query: "who are you",
          collection_names: [],
          processing_mode: "local",
          locale: "en",
        },
        stubWeaviate({ collections: [] }),
      );
      const types = typesOf(sent);

      // The retired protocol is gone: no tree_update, no nested base tree.
      expect(types).not.toContain("tree_update");
      expect(types).not.toContain("base_tree");

      // Graph emitted exactly once, strictly before the first edge.
      expect(types.filter((t) => t === "graph")).toHaveLength(1);
      const graphIdx = types.indexOf("graph");
      const edgeIdx = types.indexOf("edge");
      expect(graphIdx).toBeGreaterThanOrEqual(0);
      expect(edgeIdx).toBeGreaterThan(graphIdx);

      // text_response answers on itself: a single root → leaf hop, and it resets.
      const edges = edgesOf(sent);
      expect(edges).toHaveLength(1);
      expect(defined(edges[0]).from).toBe("root");
      expect(defined(edges[0]).to).toBe("text_response");
      expect(defined(edges[0]).reset_tree).toBe(true);

      // Answer chunks stream after the edge and before the terminal `completed`.
      const answers = answerChunkIdxs(sent);
      expect(answers.length).toBeGreaterThan(0);
      for (const ai of answers) {
        expect(ai).toBeGreaterThan(edgeIdx);
        expect(ai).toBeLessThan(types.length - 1);
      }
      expect(types[types.length - 1]).toBe("completed");

      // The graph payload is flat nodes + structural edges, never a nested tree.
      const graph = defined(sent[graphIdx]).payload as GraphPayload;
      expect(graph.nodes).toBeDefined();
      expect(Array.isArray(graph.edges)).toBe(true);
      expect("base_tree" in graph).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("aggregate: root → tool then tool → leaf, resetting only the first hop", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation(fetchStub(streamingFetch));
    try {
      const sent = await run(
        {
          user_id: "u1",
          conversation_id: "c1",
          query_id: "q2",
          query: "how many orders do we have",
          collection_names: ["Orders"],
          processing_mode: "local",
          locale: "en",
        },
        stubWeaviate({
          collections: ["Orders"],
          paginated: [{ uuid: "r1", ELYSIA_SUMMARY: "an order", total: 3 }],
        }),
      );
      const types = typesOf(sent);
      expect(types).not.toContain("tree_update");
      expect(types.filter((t) => t === "graph")).toHaveLength(1);
      expect(types.indexOf("graph")).toBeLessThan(types.indexOf("edge"));

      const edges = edgesOf(sent);
      expect(edges).toHaveLength(2);
      expect(edges[0]).toMatchObject({ from: "root", to: "aggregate", reset_tree: true });
      expect(edges[1]).toMatchObject({
        from: "aggregate",
        to: "aggregate_text_response",
        reset_tree: false,
      });

      // The tool → leaf reasoning edge precedes the answer it explains.
      const answers = answerChunkIdxs(sent);
      expect(answers.length).toBeGreaterThan(0);
      expect(answers[0]).toBeGreaterThan(types.lastIndexOf("edge"));
      expect(types[types.length - 1]).toBe("completed");
    } finally {
      spy.mockRestore();
    }
  });

  it("localizes the emitted graph + edge reasoning from the socket locale (Italian)", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation(fetchStub(streamingFetch));
    try {
      // An English greeting with an Italian UI locale: routing is language-
      // agnostic on the greeting fast path, while data.locale drives the graph
      // and reasoning text — isolating the locale plumbing end to end.
      const sent = await run(
        {
          user_id: "u1",
          conversation_id: "c1",
          query_id: "q4",
          query: "who are you",
          collection_names: [],
          processing_mode: "local",
          locale: "it",
        },
        stubWeaviate({ collections: [] }),
      );
      const graph = defined(sent[typesOf(sent).indexOf("graph")]).payload as GraphPayload;
      expect(defined(graph.nodes.root).name).toBe("Radice");
      expect(defined(graph.nodes.text_response).name).toBe("Risposta testuale");
      const edges = edgesOf(sent);
      expect(edges).toHaveLength(1);
      expect(defined(edges[0]).to).toBe("text_response");
      expect(defined(edges[0]).reasoning).toBe("Identità o saluto — nessun recupero necessario.");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("chatTurn persistence — flow view is structured, never transcript pollution", () => {
  it("stores graph/edges/preset_id as turn fields, with no messages array", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation(fetchStub(streamingFetch));
    try {
      let saved: Turn[] | undefined;
      await run(
        {
          user_id: "u1",
          conversation_id: "c1",
          query_id: "q3",
          query: "how many orders do we have",
          collection_names: ["Orders"],
          processing_mode: "local",
          locale: "en",
        },
        stubWeaviate({
          collections: ["Orders"],
          paginated: [{ uuid: "r1", ELYSIA_SUMMARY: "an order", total: 3 }],
          onSaved: (t) => {
            saved = t;
          },
        }),
      );

      expect(saved).toBeDefined();
      const rows = saved as Turn[];
      // A user row then an assistant row; neither is a graph/edge packet.
      expect(rows.map((r) => r.role)).toEqual(["user", "assistant"]);
      for (const r of rows) {
        expect(r.type).toBeUndefined(); // never a socket `graph`/`edge` message
        expect("messages" in r).toBe(false); // no nested transcript to pollute
        expect("base_tree" in r).toBe(false);
      }

      const assistant = rows[1];
      expect(defined(assistant).tool).toBe("aggregate");
      expect(defined(assistant).tool_node).toBe("aggregate_text_response");
      expect(defined(assistant).preset_id).toBe("canonical");
      expect(defined(assistant).graph_version).toBe(1);
      expect(defined(assistant).graph).toBeDefined();
      expect(defined(assistant).content).toBe("Hello there");
      // Both hops persisted, reset only on the first — replayable on reload.
      const edges = defined(assistant).edges as EdgePayload[];
      expect(edges).toHaveLength(2);
      expect(edges.map((e) => e.reset_tree)).toEqual([true, false]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("chatTurn completion — the trace reaches the reader without a reload", () => {
  it("sends the trace it persisted on the terminal frame", async () => {
    // The reasoning panel explains a turn from its trace. Persisting it alone
    // meant the explanation only appeared after a reload: the turn finished,
    // the answer was on screen, and the panel still said it was running.
    const spy = spyOn(globalThis, "fetch").mockImplementation(fetchStub(streamingFetch));
    try {
      let saved: Turn[] | undefined;
      const sent = await run(
        {
          user_id: "u1",
          conversation_id: "c1",
          query_id: "q5",
          query: "how many orders do we have",
          collection_names: ["Orders"],
          processing_mode: "local",
          locale: "en",
        },
        stubWeaviate({
          collections: ["Orders"],
          paginated: [{ uuid: "r1", ELYSIA_SUMMARY: "an order", total: 3 }],
          onSaved: (t) => {
            saved = t;
          },
        }),
      );

      const completed = defined(sent[typesOf(sent).lastIndexOf("completed")]);
      const payload = completed.payload as { trace?: TurnTrace };
      expect(payload.trace).toBeDefined();
      expect(defined(payload.trace).version).toBe(1);
      // The same object the turn stored, not a second reading of the turn: two
      // recordings of one turn would be two answers to what it did.
      expect(payload.trace).toEqual(defined(saved)[1]?.trace as TurnTrace);
    } finally {
      spy.mockRestore();
    }
  });
});
