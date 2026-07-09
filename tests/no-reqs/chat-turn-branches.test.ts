import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
  stubRouter,
  type ServiceCalls,
} from "./support/chat-turn-harness";
import type { PresetLookup } from "../../src/application/presets/preset-resolver";
import type { PresetGraph } from "../../src/domain/graph/preset-validation";
import type { TurnTrace } from "../../src/domain/trace";

const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };

let unmute: () => void = () => {};
let restoreModel: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restoreModel();
});

function turn(opts: {
  query: string;
  collectionNames?: string[];
  service?: ReturnType<typeof makeService>["service"];
  quotaStore?: ReturnType<typeof makeQuotaStore>;
  /** The preset the turn asks for. Absent: the canonical graph runs. */
  presetLookup?: PresetLookup;
  presetId?: string;
  /** How many tools the turn may run. Absent: the walk's own budget. */
  hopBudget?: number;
}) {
  const rec = frameRecorder();
  return {
    rec,
    run: runChatTurn({
      ws: WS,
      send: rec.send,
      data: {
        user_id: "guest-fingerprint-abc",
        conversation_id: "conv-1",
        query_id: "q-1",
        query: opts.query,
        collection_names: opts.collectionNames ?? [],
        locale: "en",
        ...(opts.presetId === undefined ? {} : { preset_id: opts.presetId }),
      },
      weaviateService: opts.service ?? makeService().service,
      quotaStore: opts.quotaStore ?? makeQuotaStore(1),
      accountStatus: noAccount,
      presetLookup: opts.presetLookup ?? noPresets,
      // No model download in a branch test: retrieval falls back to BM25, which
      // is what the assertions inspect anyway.
      embedQuery: async () => undefined,
      ...(opts.hopBudget === undefined ? {} : { hopBudget: opts.hopBudget }),
    }),
  };
}

describe("chat turn branches", () => {
  it("drops collection names the caller cannot see and searches only the visible one", async () => {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubModel(["Here ", "are ", "the ", "rows."]);
    restoreModel = model.restore;

    await turn({
      query: "show me a table of records",
      collectionNames: ["Visible", "Ghost"],
      service,
    }).run;

    const touched = [...calls.paginated, ...calls.searched].map((c) => c.collection_name);
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((n) => n === "Visible")).toBe(true);
    expect(touched).not.toContain("Ghost");
  });

  it("refuses a guest who is over the quota, before any graph is sent", async () => {
    const progress = frameRecorder();
    const { service } = makeService({ getTenantCollections: async () => [] });

    await runChatTurn({
      ws: WS,
      send: progress.send,
      data: {
        user_id: "guest-fingerprint-abc",
        conversation_id: "c",
        query_id: "q",
        query: "hello",
        collection_names: [],
        locale: "en",
      },
      weaviateService: service,
      quotaStore: makeQuotaStore(999),
      accountStatus: noAccount,
      presetLookup: noPresets,
    });

    const types = progress.types();
    expect(types).not.toContain("graph");
    const denial = progress.frames.find((f) => payloadOf(f).error === "guest_limit_reached");
    expect(denial).toBeDefined();
    expect(progress.frames[0]?.type).toBe("error");
  });

  it("answers without a tool when the tenant has no collections, in protocol order", async () => {
    const { service, calls } = makeService({ getTenantCollections: async () => [] });
    const model = stubModel(["No ", "data ", "here."]);
    restoreModel = model.restore;

    const { rec, run } = turn({ query: "what can you do", service });
    await run;

    expect(calls.paginated).toHaveLength(0);
    expect(calls.searched).toHaveLength(0);

    const types = rec.types();
    expect(types.filter((t) => t === "graph")).toHaveLength(1);
    expect(types.indexOf("graph")).toBeLessThan(types.indexOf("edge"));
    expect(types.indexOf("edge")).toBeLessThan(types.findIndex((t) => t === "text/end"));

    const chunks = rec.frames.filter(
      (f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true,
    );
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((c) => Number(c.stream_index))).toEqual(chunks.map((_, i) => i));
    expect(chunks.map(chunkText).join("")).toContain("No data here.");
  });

  it("sends a visible fallback when the model streams nothing, and still ends the stream", async () => {
    const { service } = makeService({ getTenantCollections: async () => [] });
    const model = stubModel([]);
    restoreModel = model.restore;

    const { rec, run } = turn({ query: "what can you do", service });
    await run;

    const chunks = rec.frames.filter(
      (f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true,
    );
    expect(chunks.length).toBeGreaterThan(0);
    const last = chunkText(chunks[chunks.length - 1] ?? {});
    expect(last).toContain("wasn't able to generate a response");

    const types = rec.types();
    // The stream terminator precedes the turn's completion frame.
    expect(types).toContain("text/end");
    expect(types.indexOf("text/end")).toBeLessThan(types.indexOf("completed"));
    expect(types[types.length - 1]).toBe("completed");
  });
});

/**
 * A graph with two decision points.
 *
 * The root offers the direct answer and the search; the search leads to the
 * aggregation. A walk that takes the search decides twice: once at the root, and
 * once at the node the search landed on — which is the whole point of the
 * traversal, and the reason the canonical graph (one level of tools) can only
 * ever ask once.
 */
const BRANCH_GRAPH: PresetGraph = {
  nodes: {
    root: {
      id: "root",
      name: "Root",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: true,
    },
    text_response: {
      id: "text_response",
      name: "Answer",
      description: null,
      instruction: null,
      is_branch: false,
      is_root: false,
    },
    query: {
      id: "query",
      name: "Search",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: false,
    },
    aggregate: {
      id: "aggregate",
      name: "Aggregate",
      description: null,
      instruction: null,
      is_branch: false,
      is_root: false,
    },
  },
  edges: [
    ["root", "text_response"],
    ["root", "query"],
    ["query", "aggregate"],
  ],
};

const BRANCH_PRESET_ID = "branch-preset";

/**
 * A graph whose search carries a rule.
 *
 * The rule holds for every question, so the walk takes the search without
 * asking the model: the branch is decided by the graph, not by the router.
 */
const RULE_GRAPH: PresetGraph = {
  nodes: {
    root: {
      id: "root",
      name: "Root",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: true,
    },
    text_response: {
      id: "text_response",
      name: "Answer",
      description: null,
      instruction: null,
      is_branch: false,
      is_root: false,
    },
    query: {
      id: "query",
      name: "Search",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: false,
      rule: { predicate: { kind: "always" } },
    },
    query_text_response: {
      id: "query_text_response",
      name: "Answer",
      description: null,
      instruction: null,
      is_branch: false,
      is_root: false,
    },
  },
  edges: [
    ["root", "text_response"],
    ["root", "query"],
    ["query", "query_text_response"],
  ],
};

const RULE_PRESET_ID = "rule-preset";

/** The authored preset the rule cases run under. */
const rulePresets: PresetLookup = {
  getPreset: async (tenantId, presetId) =>
    presetId === RULE_PRESET_ID
      ? {
          id: RULE_PRESET_ID,
          tenant_id: tenantId,
          name: "Rule",
          is_default: true,
          graph: RULE_GRAPH,
          author_id: "author-1",
          schema_version: 1,
          created_at: "",
          updated_at: "",
        }
      : null,
};

/** The authored preset the walk cases run under. */
const branchPresets: PresetLookup = {
  getPreset: async (tenantId, presetId) =>
    presetId === BRANCH_PRESET_ID
      ? {
          id: BRANCH_PRESET_ID,
          tenant_id: tenantId,
          name: "Branch",
          is_default: true,
          graph: BRANCH_GRAPH,
          author_id: "author-1",
          schema_version: 1,
          created_at: "",
          updated_at: "",
        }
      : null,
};

/**
 * A question that matches no keyword rule.
 *
 * The keyword rules run before the model is asked, so a question one of them
 * claims would never reach the router — and a test that says "the router was
 * asked" would be asserting nothing.
 */
const WALK_QUERY = "look through the archive and tell me what it holds";

/** The edges a turn emitted, in order, as "from->to". */
function edgesOf(rec: { frames: Record<string, unknown>[] }): string[] {
  return rec.frames
    .filter((frame) => frame.type === "edge")
    .map((frame) => {
      const payload = payloadOf(frame);
      return `${String(payload.from)}->${String(payload.to)}`;
    });
}

/** The edge payloads a turn emitted, in order. */
function edgePayloads(rec: { frames: Record<string, unknown>[] }): Record<string, unknown>[] {
  return rec.frames.filter((frame) => frame.type === "edge").map((frame) => payloadOf(frame));
}

/** The turn the conversation was filed with: its leaf and its trace. */
function persistedTurn(calls: ServiceCalls): { tool_node?: string; trace?: TurnTrace } | undefined {
  const saved = calls.saved[calls.saved.length - 1];
  const tree = saved?.[4];
  if (!Array.isArray(tree)) return undefined;
  const last = tree[tree.length - 1];
  return last as { tool_node?: string; trace?: TurnTrace } | undefined;
}

describe("chat turn branches — the walk", () => {
  it("asks the router again after a tool ran", async () => {
    const { service } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (offered, hop) => ({
      // The first decision takes the search — the second option the root
      // offers — and the second decision takes what that node leads to.
      tool: hop === 0 ? "query" : (offered[0] ?? "aggregate"),
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({
      query: WALK_QUERY,
      service,
      presetLookup: branchPresets,
      presetId: BRANCH_PRESET_ID,
    });
    await run;

    // The router was asked twice: at the root, and at the node the search
    // landed on.
    expect(model.hops).toHaveLength(2);
    expect(model.hops[0]).toEqual(["text_response", "query"]);
    expect(model.hops[1]).toEqual(["aggregate"]);

    // The path the walk took is a path of the authored graph.
    expect(edgesOf(rec)).toEqual(["root->query", "query->aggregate"]);
  });

  it("shows the second decision what the first tool found", async () => {
    const { service } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (offered, hop) => ({
      tool: hop === 0 ? "query" : (offered[0] ?? "aggregate"),
    }));
    restoreModel = model.restore;

    const { run } = turn({
      query: WALK_QUERY,
      service,
      presetLookup: branchPresets,
      presetId: BRANCH_PRESET_ID,
    });
    await run;

    // The first decision had nothing but the question in front of it.
    expect(model.routingPrompts[0]).not.toContain("Retrieved");
    // The second one reads what the search brought back.
    expect(model.routingPrompts[1]).toContain("Retrieved 0 record(s)");
  });

  it("ends the turn on the node that leads nowhere", async () => {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (offered, hop) => ({
      tool: hop === 0 ? "query" : (offered[0] ?? "aggregate"),
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({
      query: WALK_QUERY,
      service,
      presetLookup: branchPresets,
      presetId: BRANCH_PRESET_ID,
    });
    await run;

    // No third decision: the node the walk reached offers nothing to run.
    expect(model.hops).toHaveLength(2);
    expect(edgesOf(rec)).toEqual(["root->query", "query->aggregate"]);

    // The answer streams after the hops, and the turn is filed on the node it
    // answered at.
    const types = rec.types();
    expect(types.indexOf("edge")).toBeLessThan(types.indexOf("text"));
    expect(persistedTurn(calls)?.tool_node).toBe("aggregate");
  });

  it("stops the walk at the hop budget, and says so", async () => {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (offered, hop) => ({
      tool: hop === 0 ? "query" : (offered[0] ?? "aggregate"),
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({
      query: WALK_QUERY,
      service,
      presetLookup: branchPresets,
      presetId: BRANCH_PRESET_ID,
      hopBudget: 1,
    });
    await run;

    // The budget ended the walk after the first hop: one decision, one edge.
    expect(model.hops).toHaveLength(1);
    expect(edgesOf(rec)).toEqual(["root->query"]);

    // And the trace says the turn was cut short rather than finished.
    const trace = persistedTurn(calls)?.trace;
    expect(trace?.hops).toBe(1);
    expect(trace?.budget_hit).toBe(true);
  });

  it("emits one edge per hop, and resets the flow view only on the first", async () => {
    const { service } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (offered, hop) => ({
      tool: hop === 0 ? "query" : (offered[0] ?? "aggregate"),
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({
      query: WALK_QUERY,
      service,
      presetLookup: branchPresets,
      presetId: BRANCH_PRESET_ID,
    });
    await run;

    const edges = edgePayloads(rec);
    expect(edges).toHaveLength(2);
    expect(edges[0]?.reset_tree).toBe(true);
    expect(edges[1]?.reset_tree).toBe(false);
    // Every hop belongs to the turn's tree.
    expect(edges.map((edge) => edge.tree_index)).toEqual([0, 0]);
  });

  it("leaves a single-hop turn in the shape it always had", async () => {
    // The canonical graph is one level of tools, so a turn that answers with
    // one tool is the shape the flow view has always drawn: the edge to the
    // tool, the edge to the tool's answer leaf, one answer. The walk must not
    // change what a reader of a plain turn sees.
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], () => ({
      tool: "query",
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({ query: WALK_QUERY, service });
    await run;

    // One decision: the tool leads nowhere else to go.
    expect(model.hops).toHaveLength(1);

    // The two edges the protocol has always drawn for a retrieval tool.
    expect(edgesOf(rec)).toEqual(["root->query", "query->query_text_response"]);

    // The turn is filed on the node it answered at, and the trace says it took
    // one hop.
    expect(persistedTurn(calls)?.tool_node).toBe("query_text_response");
    expect(persistedTurn(calls)?.trace?.hops).toBe(1);
    expect(persistedTurn(calls)?.trace?.budget_hit).toBe(false);
  });
});

describe("chat turn branches — the rules", () => {
  it("takes the branch a rule decided, without asking the model", async () => {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const model = stubRouter(["The ", "archive ", "holds ", "records."], () => ({
      tool: "text_response",
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({
      query: WALK_QUERY,
      service,
      presetLookup: rulePresets,
      presetId: RULE_PRESET_ID,
    });
    await run;

    // The router was never asked: the rule decided the branch on its own.
    expect(model.hops).toHaveLength(0);

    // The walk took the rule's node, and the tool ran.
    expect(edgesOf(rec)).toEqual(["root->query", "query->query_text_response"]);
    expect(calls.searched.length).toBeGreaterThan(0);

    // And the trace says a rule decided it, so the reader can tell this turn
    // from one the router decided.
    expect(persistedTurn(calls)?.trace?.rule_fired).toEqual({ tool: "query" });
  });
});
