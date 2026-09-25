/**
 * rule-stage.test.ts — the branch that is decided before the model is asked.
 *
 * A rule is a deterministic branch: the graph says "if this holds, that tool
 * runs", and the router is not consulted at all. This file drives the rule
 * stage and the walk that consults it, with two doubles — a router that
 * answers with a scripted choice and remembers what it was asked, and a tool
 * runner that reports what a tool produced.
 *
 * Nothing here talks to a model, to Weaviate or to a socket. What is under test
 * is the branch itself: which rule fires, that the router stays out of it, that
 * the rule's inputs reach the tool, and that the trace says a rule fired.
 */

import { describe, expect, it } from "bun:test";
import { ruleStage } from "../../src/application/chat/pipeline/rule-stage";
import {
  runTraversal,
  type TraversalDecisionRequest,
  type TraversalDecider,
} from "../../src/application/chat/pipeline/traversal-stage";
import type { AgentDecision } from "../../src/application/agents/agent-service";
import { optionsAt } from "../../src/domain/graph/traversal";
import type { ToolName } from "../../src/domain/graph/tool-registry";
import type { PresetGraph } from "../../src/domain/graph/preset-validation";
import type { ToolRule } from "@enviria/contracts";

const node = (id: string, isBranch: boolean, rule?: ToolRule) => ({
  id,
  name: id,
  description: null,
  instruction: null,
  is_branch: isBranch,
  is_root: id === "root",
  ...(rule === undefined ? {} : { rule }),
});

const graphOf = (
  nodes: Record<string, ReturnType<typeof node>>,
  edges: [string, string][],
): PresetGraph => ({ nodes, edges });

/**
 * root → { query, web_search }, query → its answer leaf.
 *
 * The two tools the router may choose between, one of which carries a rule.
 */
const twoTools = (rule?: ToolRule) =>
  graphOf(
    {
      root: node("root", true),
      query: node("query", true, rule),
      web_search: node("web_search", true),
      query_text_response: node("query_text_response", false),
    },
    [
      ["root", "query"],
      ["root", "web_search"],
      ["query", "query_text_response"],
    ],
  );

/**
 * root → research → { query, web_search }, query → its answer leaf.
 *
 * The tools hang under a branch, so the rule sits two levels down from the
 * decision point the walk starts at.
 */
const underABranch = (rule?: ToolRule) =>
  graphOf(
    {
      root: node("root", true),
      research: node("research", true),
      query: node("query", true, rule),
      web_search: node("web_search", true),
      query_text_response: node("query_text_response", false),
    },
    [
      ["root", "research"],
      ["research", "query"],
      ["research", "web_search"],
      ["query", "query_text_response"],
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
function scriptedTools() {
  const ran: ToolName[] = [];
  const inputs: (Record<string, unknown> | undefined)[] = [];
  const runTool = async (decision: AgentDecision, ruleInputs?: Record<string, unknown>) => {
    ran.push(decision.tool);
    inputs.push(ruleInputs);
    return {
      completed: true as const,
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: `ran ${decision.tool}`,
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
  return { runTool, ran, inputs };
}

const edgeRecorder = () => {
  const edges: { from: string; to: string; reasoning: string; reset: boolean }[] = [];
  const sendEdge = (from: string, to: string, reasoning: string, reset: boolean) => {
    edges.push({ from, to, reasoning, reset });
  };
  return { edges, sendEdge };
};

const ALL_TOOLS: ToolName[] = [
  "text_response",
  "query",
  "aggregate",
  "visualize",
  "retrieve_structured",
  "web_search",
];

const noThinking = () => {};

/** The rule stage for a turn whose question is about incidents. */
const rulesFor = (query = "how many incidents last quarter") =>
  ruleStage({
    locale: "en",
    facts: { query, hasCollections: true, webSearch: false },
  });

describe("the rule stage", () => {
  it("a met rule takes its node", () => {
    const preset = twoTools({ predicate: { kind: "always" } });
    const met = rulesFor()({
      graph: preset,
      options: optionsAt(preset, "root"),
      ranTools: [],
    });

    expect(met?.tool).toBe("query");
    expect(met?.path).toEqual(["query"]);
  });

  it("says why it decided, in the reader's language", () => {
    const preset = twoTools({ predicate: { kind: "always" } });
    const met = rulesFor()({
      graph: preset,
      options: optionsAt(preset, "root"),
      ranTools: [],
    });

    expect(met?.reasoning.length).toBeGreaterThan(0);
    // The reason is a localized sentence, not the key that was looked up.
    expect(met?.reasoning).not.toBe("graph.reasoning.ruleFired");
  });

  it("an unmet rule takes nothing", () => {
    const preset = twoTools({ predicate: { kind: "query_contains", value: "revenue" } });
    const met = rulesFor()({
      graph: preset,
      options: optionsAt(preset, "root"),
      ranTools: [],
    });

    expect(met).toBeUndefined();
  });

  it("a node without a rule takes nothing", () => {
    const preset = twoTools();
    const met = rulesFor()({
      graph: preset,
      options: optionsAt(preset, "root"),
      ranTools: [],
    });

    expect(met).toBeUndefined();
  });

  it("a rule on a tool under a branch applies when the branch is reachable", () => {
    const preset = underABranch({ predicate: { kind: "always" } });
    const met = rulesFor()({
      graph: preset,
      options: optionsAt(preset, "root"),
      ranTools: [],
    });

    expect(met?.tool).toBe("query");
    // The path says which way the walk went: through the branch.
    expect(met?.path).toEqual(["research", "query"]);
  });

  it("the first rule that holds decides", () => {
    const preset = graphOf(
      {
        root: node("root", true),
        query: node("query", true, { predicate: { kind: "always" } }),
        web_search: node("web_search", true, { predicate: { kind: "always" } }),
        query_text_response: node("query_text_response", false),
      },
      [
        ["root", "query"],
        ["root", "web_search"],
        ["query", "query_text_response"],
      ],
    );
    const met = rulesFor()({
      graph: preset,
      options: optionsAt(preset, "root"),
      ranTools: [],
    });

    expect(met?.tool).toBe("query");
  });
});

describe("the walk, with rules", () => {
  it("the router is not consulted when a rule is met", async () => {
    const { decide, asked } = scriptedDecider(["web_search"]);
    const { runTool, ran } = scriptedTools();
    const { edges, sendEdge } = edgeRecorder();

    await runTraversal({
      graph: twoTools({ predicate: { kind: "always" } }),
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge,
      sendThinking: noThinking,
    });

    expect(asked).toHaveLength(0);
    // The rule's tool ran, not the one the router would have chosen.
    expect(ran).toEqual(["query"]);
    expect(edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual([
      "root->query",
      "query->query_text_response",
    ]);
  });

  it("an unmet rule changes nothing", async () => {
    const { decide, asked } = scriptedDecider(["web_search"]);
    const { runTool, ran } = scriptedTools();

    await runTraversal({
      graph: twoTools({ predicate: { kind: "query_contains", value: "revenue" } }),
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(asked).toHaveLength(1);
    expect(ran).toEqual(["web_search"]);
  });

  it("the rule's inputs reach the tool unchanged", async () => {
    const { decide } = scriptedDecider(["web_search"]);
    const { runTool, inputs } = scriptedTools();
    const inputs_ = { searchQuery: "revenue by region", limit: 10 };

    await runTraversal({
      graph: twoTools({ predicate: { kind: "always" }, inputs: inputs_ }),
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(inputs[0]).toEqual(inputs_);
  });

  it("a tool that ran without a rule is given no inputs", async () => {
    const { decide } = scriptedDecider(["web_search"]);
    const { runTool, inputs } = scriptedTools();

    await runTraversal({
      graph: twoTools(),
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(inputs[0]).toBeUndefined();
  });

  it("the trace records the rule", async () => {
    const { decide } = scriptedDecider(["web_search"]);
    const { runTool } = scriptedTools();

    const result = await runTraversal({
      graph: twoTools({ predicate: { kind: "always" } }),
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(result.ruleFired).toEqual({ tool: "query" });
  });

  it("a walk with no rule records no rule", async () => {
    const { decide } = scriptedDecider(["web_search"]);
    const { runTool } = scriptedTools();

    const result = await runTraversal({
      graph: twoTools(),
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    expect(result.ruleFired).toBeUndefined();
  });

  it("a rule that fires after a tool ran reads what the turn has run", async () => {
    // The second decision point is the node the first tool led to: a rule
    // there reads the tools the walk has already run.
    const preset = graphOf(
      {
        root: node("root", true),
        query: node("query", true),
        aggregate: node("aggregate", true, { predicate: { kind: "tool_ran", tool: "query" } }),
        aggregate_text_response: node("aggregate_text_response", false),
      },
      [
        ["root", "query"],
        ["query", "aggregate"],
        ["aggregate", "aggregate_text_response"],
      ],
    );
    const { decide, asked } = scriptedDecider(["query", "aggregate"]);
    const { runTool, ran } = scriptedTools();

    await runTraversal({
      graph: preset,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide,
      runTool,
      rules: rulesFor(),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: noThinking,
    });

    // The router was asked once — at the root, where the rule does not hold —
    // and not again at the node the query led to.
    expect(asked).toHaveLength(1);
    expect(ran).toEqual(["query", "aggregate"]);
  });
});
