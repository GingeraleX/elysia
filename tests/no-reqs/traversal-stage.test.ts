/**
 * traversal-stage.test.ts — the loop that walks the graph.
 *
 * The stage is driven with two doubles: a router that answers with a scripted
 * choice, and a tool runner that reports what a tool produced. Nothing here
 * talks to a model, to Weaviate or to a socket — what is under test is the
 * walk itself: how many times the router is asked, what the second decision
 * can see, when the walk stops, and which edges it emits.
 *
 * The graphs are the three shapes that matter: a graph with two decision
 * points (the walk asks twice), a graph whose tool leads straight to an answer
 * (the walk stops), and a graph that leads back on itself (the budget stops
 * it).
 */

import { describe, expect, it } from "bun:test";
import {
  runTraversal,
  type TraversalDecisionRequest,
  type TraversalDecider,
} from "../../src/application/chat/pipeline/traversal-stage";
import type { AgentDecision } from "../../src/application/agents/agent-service";
import type { ToolName } from "../../src/domain/graph/tool-registry";
import type { PresetGraph } from "../../src/domain/graph/preset-validation";

const node = (id: string, isBranch: boolean) => ({
  id,
  name: id,
  description: null,
  instruction: null,
  is_branch: isBranch,
  is_root: id === "root",
});

const graphOf = (
  nodes: Record<string, ReturnType<typeof node>>,
  edges: [string, string][],
): PresetGraph => ({ nodes, edges });

/**
 * root → { query, web_search }, query → { aggregate, visualize },
 * aggregate → its answer leaf.
 *
 * Two decision points: the router is asked at the root, and again at the node
 * the first tool landed on.
 */
const twoDecisions = graphOf(
  {
    root: node("root", true),
    query: node("query", true),
    web_search: node("web_search", true),
    aggregate: node("aggregate", true),
    visualize: node("visualize", true),
    aggregate_text_response: node("aggregate_text_response", false),
  },
  [
    ["root", "query"],
    ["root", "web_search"],
    ["query", "aggregate"],
    ["query", "visualize"],
    ["aggregate", "aggregate_text_response"],
  ],
);

/** root → query → its answer leaf: one decision point, one hop. */
const oneDecision = graphOf(
  {
    root: node("root", true),
    query: node("query", true),
    query_text_response: node("query_text_response", false),
  },
  [
    ["root", "query"],
    ["query", "query_text_response"],
  ],
);

/** root → query → query → … : a graph that never ends on its own. */
const endless = graphOf(
  {
    root: node("root", true),
    query: node("query", true),
    query_text_response: node("query_text_response", false),
  },
  [
    ["root", "query"],
    ["query", "query"],
  ],
);

/** A router that answers with a scripted choice, and remembers what it was asked. */
function scriptedDecider(tools: readonly string[]) {
  const asked: TraversalDecisionRequest[] = [];
  let index = 0;
  const decide: TraversalDecider = async (request) => {
    asked.push(request);
    const tool = (tools[Math.min(index, tools.length - 1)] ?? "query") as ToolName;
    index += 1;
    const decision: AgentDecision = {
      tool,
      reasoning: `chose ${tool}`,
      fallback: false,
    };
    return { decision, reasoning: `chose ${tool}` };
  };
  return { decide, asked };
}

/** A tool runner that reports a message per tool, and remembers what ran. */
function scriptedTools(messages: readonly string[] = []) {
  const ran: ToolName[] = [];
  const runTool = async (decision: AgentDecision) => {
    ran.push(decision.tool);
    return {
      completed: true as const,
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: messages[ran.length - 1] ?? `ran ${decision.tool}`,
      systemParts: {
        instruction: "",
        identity: "",
        agent: "",
        language: "",
        context: `context of ${decision.tool}`,
        summary: "",
        extra: "",
        text: `context of ${decision.tool}`,
      },
    };
  };
  return { runTool, ran };
}

/** Collect the edges the walk emits. */
function edgeRecorder() {
  const edges: { from: string; to: string; reasoning: string; reset: boolean }[] = [];
  const sendEdge = (from: string, to: string, reasoning: string, reset: boolean) => {
    edges.push({ from, to, reasoning, reset });
  };
  return { edges, sendEdge };
}

/** Every tool the deployment could run — the walk is offered all of them. */
const ALL_TOOLS: ToolName[] = [
  "text_response",
  "query",
  "aggregate",
  "visualize",
  "retrieve_structured",
  "web_search",
];

const noThinking = () => {};

describe("runTraversal — the walk", () => {
  it("asks the router again after a tool ran", async () => {
    const { decide, asked } = scriptedDecider(["query", "aggregate"]);
    const { runTool, ran } = scriptedTools();
    const { edges, sendEdge } = edgeRecorder();

    const result = await runTraversal({
      graph: twoDecisions,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      sendEdge,
      sendThinking: noThinking,
    });

    expect(asked).toHaveLength(2);
    expect(ran).toEqual(["query", "aggregate"]);
    expect(result.hops).toBe(2);
    expect(result.completed).toBe(true);
    expect(edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual([
      "root->query",
      "query->aggregate",
      "aggregate->aggregate_text_response",
    ]);
  });

  it("shows the second decision what the first tool produced", async () => {
    const { decide, asked } = scriptedDecider(["query", "aggregate"]);
    const { runTool } = scriptedTools(["the query found three orders"]);

    await runTraversal({
      graph: twoDecisions,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(asked[0]?.context).toBe("");
    expect(asked[1]?.context).toContain("the query found three orders");
  });

  it("stops at an end node", async () => {
    const { decide, asked } = scriptedDecider(["query"]);
    const { runTool, ran } = scriptedTools();
    const { edges, sendEdge } = edgeRecorder();

    const result = await runTraversal({
      graph: oneDecision,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      sendEdge,
      sendThinking: noThinking,
    });

    expect(ran).toEqual(["query"]);
    expect(asked).toHaveLength(1);
    expect(result.answeredNodeId).toBe("query_text_response");
    expect(edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual([
      "root->query",
      "query->query_text_response",
    ]);
  });

  it("asks the router even when the node offers only one tool", async () => {
    const { decide, asked } = scriptedDecider(["query"]);
    const { runTool, ran } = scriptedTools();

    await runTraversal({
      graph: oneDecision,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(asked).toHaveLength(1);
    expect(ran).toEqual(["query"]);
  });

  it("stops at the hop budget and says so", async () => {
    const { decide } = scriptedDecider(["query"]);
    const { runTool, ran } = scriptedTools();

    const result = await runTraversal({
      graph: endless,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
      budget: 3,
    });

    expect(ran).toHaveLength(3);
    expect(result.hops).toBe(3);
    expect(result.budgetHit).toBe(true);
  });

  it("emits one edge per hop, and resets only on the first", async () => {
    const { decide } = scriptedDecider(["query", "aggregate"]);
    const { runTool } = scriptedTools();
    const { edges, sendEdge } = edgeRecorder();

    await runTraversal({
      graph: twoDecisions,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      sendEdge,
      sendThinking: noThinking,
    });

    expect(edges).toHaveLength(3);
    expect(edges[0]?.reset).toBe(true);
    expect(edges[1]?.reset).toBe(false);
    expect(edges[2]?.reset).toBe(false);
  });

  it("stops the turn when a tool cannot run", async () => {
    const { decide } = scriptedDecider(["query"]);
    const result = await runTraversal({
      graph: oneDecision,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool: async () => ({ completed: false }),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(result.completed).toBe(false);
    expect(result.hops).toBe(0);
  });
});
