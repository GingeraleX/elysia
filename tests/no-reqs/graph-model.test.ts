/**
 * graphModel.test.ts — canonical flow-view graph, built from ToolRegistry.
 *
 * Offline (no Weaviate/Postgres/model): the graph is a pure projection of the
 * deployment's registered tools + the locale resources, so completeness, leaf
 * convention, branch/root flags, authored metadata and localization are all
 * assertable without a running stack.
 */

import { describe, it, expect } from "bun:test";
import {
  buildAvailableGraph,
  leafNodeId,
  narrowGraphToTools,
  rootLabel,
  toolNodeLabel,
  leafLabel,
  reasoningText,
} from "../../src/domain/graph/graph-model";
import { createToolRegistry, registeredToolNames } from "../../src/domain/graph/tool-registry";
import { defined } from "../support/narrow";

const ALL = { hasCollections: true, webSearch: true };

describe("graphModel.leafNodeId", () => {
  it("text_response is its own leaf", () => {
    expect(leafNodeId("text_response")).toBe("text_response");
  });
  it("retrieval tools split into <tool>_text_response", () => {
    expect(leafNodeId("query")).toBe("query_text_response");
    expect(leafNodeId("aggregate")).toBe("aggregate_text_response");
    expect(leafNodeId("web_search")).toBe("web_search_text_response");
  });
});

describe("graphModel.buildAvailableGraph — completeness", () => {
  it("builds root + every tool + a leaf per retrieval tool when all are available", () => {
    const g = buildAvailableGraph(ALL, "en");
    // root + 7 tools + 6 leaves (every tool except text_response, which is its own leaf)
    expect(Object.keys(g.nodes)).toHaveLength(14);
    expect(g.nodes.root).toBeDefined();
    for (const tool of [
      "text_response",
      "recall",
      "query",
      "aggregate",
      "visualize",
      "retrieve_structured",
      "web_search",
    ]) {
      expect(g.nodes[tool]).toBeDefined();
    }
    for (const tool of [
      "recall",
      "query",
      "aggregate",
      "visualize",
      "retrieve_structured",
      "web_search",
    ]) {
      expect(g.nodes[`${tool}_text_response`]).toBeDefined();
    }
    // 7 root→tool edges + 6 tool→leaf edges
    expect(g.edges).toHaveLength(13);
    expect(g.edges).toContainEqual(["root", "query"]);
    expect(g.edges).toContainEqual(["query", "query_text_response"]);
  });

  it("offers only the conversation tools with no collections and no web search", () => {
    const g = buildAvailableGraph({ hasCollections: false, webSearch: false }, "en");
    expect(Object.keys(g.nodes).sort()).toEqual([
      "recall",
      "recall_text_response",
      "root",
      "text_response",
    ]);
    expect(g.edges).toHaveLength(3);
    expect(g.edges).toContainEqual(["root", "text_response"]);
    expect(g.edges).toContainEqual(["root", "recall"]);
    expect(g.edges).toContainEqual(["recall", "recall_text_response"]);
  });

  it("drops web_search when SearXNG is unavailable but keeps the knowledge tools", () => {
    const g = buildAvailableGraph({ hasCollections: true, webSearch: false }, "en");
    expect(g.nodes.web_search).toBeUndefined();
    expect(g.nodes.query).toBeDefined();
    // root + 6 tools + 5 leaves
    expect(Object.keys(g.nodes)).toHaveLength(12);
  });

  it("hides a tool the user disabled so the graph matches what the router can pick", () => {
    // The opt-outs live with the registry, so this test owns them instead of
    // switching web_search off for every other test in the process.
    const registry = createToolRegistry();
    const userId = "graph-user";
    registry.setEnabled(userId, "web_search", false);

    const g = buildAvailableGraph({ ...ALL, userId }, "en", registry);

    expect(g.nodes.web_search).toBeUndefined();
    expect(g.nodes.web_search_text_response).toBeUndefined();
    expect(g.edges).not.toContainEqual(["root", "web_search"]);
    // …and the process-wide registry never saw it.
    expect(buildAvailableGraph({ ...ALL, userId }, "en").nodes.web_search).toBeDefined();
  });
});

describe("graphModel.buildAvailableGraph — authored metadata & flags", () => {
  it("marks the root as root + branch, and never bakes reasoning into a node", () => {
    const g = buildAvailableGraph(ALL, "en");
    expect(defined(g.nodes.root).is_root).toBe(true);
    expect(defined(g.nodes.root).is_branch).toBe(true);
    expect(defined(g.nodes.root).description).toBeNull();
    // No node carries a `reasoning` field — that lives on traversal edges only.
    for (const node of Object.values(g.nodes)) {
      expect("reasoning" in node).toBe(false);
    }
  });

  it("gives tool nodes the authored docstring and leaves a null description", () => {
    const g = buildAvailableGraph(ALL, "en");
    expect(defined(g.nodes.query).is_branch).toBe(true);
    expect(defined(g.nodes.query).is_root).toBe(false);
    expect(typeof defined(g.nodes.query).description).toBe("string");
    expect((defined(g.nodes.query).description ?? "").length).toBeGreaterThan(20);
    // text_response answers on itself → not a branch
    expect(defined(g.nodes.text_response).is_branch).toBe(false);
    const leaf = g.nodes.query_text_response;
    expect(defined(leaf).is_branch).toBe(false);
    expect(defined(leaf).is_root).toBe(false);
    expect(defined(leaf).description).toBeNull();
  });
});

describe("graphModel — localization", () => {
  it("resolves node labels per locale, never hardcoded English", () => {
    expect(rootLabel("en")).toBe("Root");
    expect(rootLabel("it")).toBe("Radice");
    expect(toolNodeLabel("query", "en")).toBe("Search Documents");
    expect(toolNodeLabel("query", "it")).toBe("Cerca documenti");
    expect(leafLabel("aggregate", "en")).toBe("Aggregate answer");
    expect(leafLabel("aggregate", "it")).toBe("Aggrega risposta");
  });

  it("builds an Italian graph with Italian node names", () => {
    const g = buildAvailableGraph(ALL, "it");
    expect(defined(g.nodes.root).name).toBe("Radice");
    expect(defined(g.nodes.text_response).name).toBe("Risposta testuale");
    expect(defined(g.nodes.web_search).name).toBe("Ricerca web");
    expect(defined(g.nodes.query_text_response).name).toBe("Cerca documenti risposta");
  });

  it("resolves router reasoning keys to localized text", () => {
    expect(reasoningText("identityGreeting", "en")).toBe(
      "Identity or greeting — no retrieval needed.",
    );
    expect(reasoningText("identityGreeting", "it")).toBe(
      "Identità o saluto — nessun recupero necessario.",
    );
    expect(reasoningText("aggregateKeyword", "en")).toBe("Aggregation keyword detected.");
  });
});

describe("graphModel.narrowGraphToTools", () => {
  const full = buildAvailableGraph({ hasCollections: true, webSearch: true, erp: true }, "en");
  const noErp = registeredToolNames({ hasCollections: true, webSearch: true });
  const custom = {
    id: "custom",
    name: "Custom",
    description: null,
    instruction: null,
    is_branch: false,
    is_root: false,
  };

  it("drops the silkode branch when ERP is not registered", () => {
    const g = narrowGraphToTools(full, noErp);

    expect(g.nodes.silkode).toBeUndefined();
    expect(g.nodes.silkode_text_response).toBeUndefined();
    expect(g.edges.some(([from, to]) => from === "silkode" || to === "silkode")).toBe(false);
    expect(g.nodes.root).toBeDefined();
    expect(g.nodes.query).toBeDefined();
    expect(g.nodes.query_text_response).toBeDefined();
  });

  it("keeps the graph whole when every tool is registered", () => {
    const tools = registeredToolNames({ hasCollections: true, webSearch: true, erp: true });

    expect(narrowGraphToTools(full, tools)).toEqual(full);
  });

  it("prunes a tenant node orphaned by a removed tool", () => {
    const graph = {
      nodes: { ...full.nodes, custom },
      edges: [...full.edges, ["silkode", "custom"] as [string, string]],
    };

    expect(narrowGraphToTools(graph, noErp).nodes.custom).toBeUndefined();
  });

  it("keeps a tenant node under a live tool and preserves the options", () => {
    const graph = {
      nodes: { ...full.nodes, custom },
      edges: [...full.edges, ["query", "custom"] as [string, string]],
      options: { summarise: false },
    };
    const g = narrowGraphToTools(graph, noErp);

    expect(g.nodes.custom).toBeDefined();
    expect(g.options).toEqual({ summarise: false });
  });
});
