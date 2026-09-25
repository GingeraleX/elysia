/**
 * The two tool ports: the registry the router reads, and the dispatch table the
 * tool stage runs.
 *
 * Both used to be reached by importing a module-level constant, which meant a
 * caller who wanted a different catalog or a substitute handler had no seam —
 * only `mock.module`, which replaces the file for every test in the process.
 * These cases pin that the seams are real: the default instances behave exactly
 * like the functions they wrap, and an injected one is what the consumer
 * actually reads.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  buildAvailableGraph,
  localizePresetGraph,
  toolNodeLabel,
} from "../../src/domain/graph/graph-model";
import {
  TOOL_SPECS,
  createToolRegistry,
  registeredToolNames,
  setToolEnabled,
  toolRegistry,
  type ToolRegistry,
} from "../../src/domain/graph/tool-registry";
import { decideIntent } from "../../src/application/agents/agent-service";
import {
  builtinToolDispatch,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tool-stage";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import { defined } from "../support/narrow";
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
const ALL = { hasCollections: true, webSearch: true };
/** Never reached by the fast paths these tests drive; kept offline. */
const EP = { url: "", apiKey: "", model: "test-model", provider: "local" };

let restore: () => void = () => {};
afterEach(() => {
  restore();
});

describe("ToolRegistry — the default instance", () => {
  it("should expose the same catalog as the free functions it delegates to", () => {
    expect(toolRegistry.specs.map((spec) => spec.id)).toEqual(Object.keys(TOOL_SPECS));
    expect(toolRegistry.spec("aggregate")).toBe(TOOL_SPECS.aggregate);
    expect(toolRegistry.registeredNames(ALL)).toEqual(registeredToolNames(ALL));
  });

  it("should narrow ids and resolve leaves the way the module functions do", () => {
    expect(toolRegistry.isToolName("query")).toBe(true);
    expect(toolRegistry.isToolName("nope")).toBe(false);
    expect(toolRegistry.outcomes("query")).toEqual(TOOL_SPECS.query.outcomes);
    expect(toolRegistry.primaryOutcome("query")).toBe("query_text_response");
    // An id the catalog does not know still gets the conventional leaf name.
    expect(toolRegistry.primaryOutcome("nope")).toBe("nope_text_response");
  });

  it("should read back an opt-out written through it", () => {
    const registry = createToolRegistry();
    registry.setEnabled("u", "visualize", false);
    expect(registry.disabledFor("u")).toEqual(["visualize"]);
    expect(registry.isEnabledFor("u", "visualize")).toBe(false);
    expect(registry.isEnabledFor("u", "query")).toBe(true);
  });

  it("should keep two registries independent, and the free helpers on the default one", () => {
    // The opt-out store belongs to the registry: one built for a test says
    // nothing about the process-wide one.
    const mine = createToolRegistry();
    mine.setEnabled("u", "query", false);
    expect(toolRegistry.isEnabledFor("u", "query")).toBe(true);

    // The REST routes still hold no registry, so their helpers write to the
    // default one — the single answer the whole process shares.
    const userId = "test-ports-shared-user";
    try {
      setToolEnabled(userId, "visualize", false);
      expect(toolRegistry.disabledFor(userId)).toEqual(["visualize"]);
    } finally {
      setToolEnabled(userId, "visualize", true);
    }
  });
});

describe("buildAvailableGraph — injected registry", () => {
  it("should draw exactly the tools the injected registry reports", () => {
    // Injection narrows the catalog; it cannot extend it, because a node id is
    // a compile-time union and the graph is the picture the router can pick
    // from. A tenant-scoped subset is the honest use.
    const subset: ToolRegistry = {
      ...toolRegistry,
      registered: () => [TOOL_SPECS.text_response, TOOL_SPECS.aggregate],
    };

    const g = buildAvailableGraph(ALL, "en", subset);

    expect(Object.keys(g.nodes).sort()).toEqual([
      "aggregate",
      "aggregate_text_response",
      "root",
      "text_response",
    ]);
    expect(g.edges).toEqual([
      ["root", "text_response"],
      ["root", "aggregate"],
      ["aggregate", "aggregate_text_response"],
    ]);
    // The default registry still draws every tool it ships.
    expect(Object.keys(buildAvailableGraph(ALL, "en").nodes)).toHaveLength(14);
  });

  it("should ask the injected registry whether a tool is enabled", () => {
    const allOff: ToolRegistry = { ...toolRegistry, isEnabledFor: () => false };
    const g = buildAvailableGraph(ALL, "en", allOff);
    expect(Object.keys(g.nodes)).toEqual(["root"]);
    expect(g.edges).toEqual([]);
  });
});

describe("localizePresetGraph — injected registry", () => {
  it("should take a tool's docstring from the registry it is given", () => {
    const substitute: ToolRegistry = {
      ...toolRegistry,
      spec: (tool) => ({ ...toolRegistry.spec(tool), description: "A substitute docstring." }),
    };
    const node = {
      id: "query",
      name: "Search Documents",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: false,
    };

    const localized = localizePresetGraph({ nodes: { query: node }, edges: [] }, "en", substitute);

    expect(defined(localized.nodes.query).description).toBe("A substitute docstring.");
    // …and the localization itself still applies to the node's label.
    expect(defined(localized.nodes.query).name).toBe(toolNodeLabel("query", "en"));
    expect(
      defined(localizePresetGraph({ nodes: { query: node }, edges: [] }, "en").nodes.query)
        .description,
    ).toBe(TOOL_SPECS.query.description);
  });
});

describe("decideIntent — injected registry", () => {
  it("should not route to a tool the injected registry has excluded", async () => {
    // The same query reaches `aggregate` through the keyword rule on the
    // default registry (see agentServiceReasoning). Excluding it there must
    // send the router past the rule instead of straight to the tool.
    const noAggregate: ToolRegistry = { ...toolRegistry, disabledFor: () => ["aggregate"] };
    const model = stubModel([], { tool: "query", reasoning: "" });
    restore = model.restore;

    const excluded = await decideIntent("how many orders do we have", true, "", EP, {
      webSearch: false,
      registry: noAggregate,
    });
    const allowed = await decideIntent("how many orders do we have", true, "", EP, {
      webSearch: false,
    });

    expect(excluded.tool).toBe("query");
    expect(allowed.tool).toBe("aggregate");
  });
});

describe("runToolStage — injected dispatch", () => {
  async function aggregateTurn(toolDispatch?: ToolDispatch) {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Docs", name: "Docs" }],
    });
    const model = stubModel(["An answer."], { tool: "aggregate", reasoning: "counted" });
    restore = model.restore;
    const rec = frameRecorder();
    await runChatTurn({
      ws: WS,
      send: rec.send,
      data: {
        user_id: "guest-fp",
        conversation_id: "c",
        query_id: "q",
        query: "how many rows are there?",
        collection_names: ["Docs"],
        tree_index: 0,
        locale: "en",
      },
      weaviateService: service,
      quotaStore: makeQuotaStore(1),
      accountStatus: noAccount,
      presetLookup: noPresets,
      toolDispatch,
    });
    const edges = rec.frames.filter((frame) => frame.type === "edge").map(payloadOf);
    return { calls, edges, rec };
  }

  it("should run the injected handler instead of the built-in one", async () => {
    const unmute = muteLogs();
    try {
      const seen: string[] = [];
      const substitute: ToolDispatch = {
        ...builtinToolDispatch,
        aggregate: async (ctx) => {
          seen.push(ctx.query);
          return {
            envRecords: [],
            webResults: [],
            webSearchError: "",
            toolMessage: "substitute ran",
          };
        },
      };

      const { calls, edges } = await aggregateTurn(substitute);

      expect(seen).toEqual(["how many rows are there?"]);
      // The built-in aggregate asks the database for the numbers; the
      // substitute never does.
      expect(calls.aggregated).toHaveLength(0);
      expect(defined(edges.find((edge) => edge.from === "aggregate")).reasoning).toBe(
        "substitute ran",
      );
    } finally {
      unmute();
    }
  });

  it("should run the built-in handler when no table is injected", async () => {
    const unmute = muteLogs();
    try {
      const { calls, edges, rec } = await aggregateTurn();

      // The built-in aggregate asks the database for the numbers — it fetches no
      // page of records to summarise.
      expect(calls.aggregated).toHaveLength(1);
      expect(calls.paginated).toHaveLength(0);
      expect(defined(edges.find((edge) => edge.from === "aggregate")).reasoning).not.toBe(
        "substitute ran",
      );
      expect(rec.types()).toContain("text/end");
    } finally {
      unmute();
    }
  });

  it("should keep a handler for every tool in the catalog", () => {
    // The type already refuses a gap; this is the runtime statement that the
    // table and the catalog are the same six tools.
    expect(Object.keys(builtinToolDispatch).sort()).toEqual(Object.keys(TOOL_SPECS).sort());
  });
});
