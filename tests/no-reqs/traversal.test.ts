/**
 * traversal.test.ts — the vocabulary of a traversal over a preset graph.
 *
 * The graph a preset stores is a tree; the traversal walks it. This file pins
 * the pure part of that walk: what a node *is*, which tools a node offers, and
 * where the turn answers when a node offers none.
 *
 * Two graphs are used. The canonical one is what a tenant with no authored
 * preset runs: the root offers every registered tool and each tool hangs on
 * its own answer leaf. The authored one is a deeper tree — a bucket under the
 * root, two tools under the bucket — because that is the shape the traversal
 * has to understand for the authored graph to be more than a picture.
 */

import { describe, expect, it } from "bun:test";
import {
  HOP_BUDGET,
  answerPathAt,
  describeNode,
  optionsAt,
} from "../../src/domain/graph/traversal";
import { canonicalPreset, type PresetGraph } from "../../src/domain/graph/preset-validation";

const canonical = canonicalPreset("en").graph;

const node = (id: string, isBranch: boolean) => ({
  id,
  name: id,
  description: null,
  instruction: null,
  is_branch: isBranch,
  is_root: id === "root",
});

/**
 * root → research → { query, aggregate }, and query → its answer leaf.
 *
 * A bucket ("research") groups tools; the traversal has to reach the tools
 * under it and say how it got there.
 */
const authored: PresetGraph = {
  nodes: {
    root: node("root", true),
    research: node("research", true),
    query: node("query", true),
    aggregate: node("aggregate", true),
    query_text_response: node("query_text_response", false),
  },
  edges: [
    ["root", "research"],
    ["research", "query"],
    ["research", "aggregate"],
    ["query", "query_text_response"],
  ],
};

describe("describeNode — what a node is", () => {
  it("reads the root of the canonical graph as a node that leads to every tool", () => {
    const root = describeNode(canonical, "root");
    expect(root.tool).toBeNull();
    expect(root.end).toBe(false);
    expect(root.children).toContain("query");
    expect(root.children).toContain("text_response");
  });

  it("reads a registered tool as a tool, wherever it sits in the graph", () => {
    expect(describeNode(canonical, "aggregate").tool).toBe("aggregate");
    expect(describeNode(authored, "research").tool).toBeNull();
  });

  it("reads a node that leads nowhere as the end of the walk", () => {
    expect(describeNode(canonical, "query_text_response").end).toBe(true);
    expect(describeNode(authored, "query_text_response").end).toBe(true);
    // A tool that leads nowhere is both: it is a tool, and the walk ends there.
    expect(describeNode(canonical, "text_response").tool).toBe("text_response");
    expect(describeNode(canonical, "text_response").end).toBe(true);
  });
});

describe("optionsAt — what a node offers", () => {
  it("offers every tool the root leads to", () => {
    const tools = optionsAt(canonical, "root").map((option) => option.tool);
    expect(tools).toContain("query");
    expect(tools).toContain("aggregate");
    expect(tools).toContain("text_response");
  });

  it("offers a tool with the path that reaches it", () => {
    const options = optionsAt(canonical, "root");
    const query = options.find((option) => option.tool === "query");
    expect(query?.path).toEqual(["query"]);
  });

  it("offers the tools under a bucket, with the bucket in the path", () => {
    expect(optionsAt(authored, "root")).toEqual([
      { tool: "query", path: ["research", "query"] },
      { tool: "aggregate", path: ["research", "aggregate"] },
    ]);
  });

  it("does not offer an answer node: a leaf is where the walk stops, not a choice", () => {
    expect(optionsAt(canonical, "query")).toEqual([]);
    expect(optionsAt(canonical, "query_text_response")).toEqual([]);
    expect(optionsAt(authored, "query")).toEqual([]);
  });
});

describe("answerPathAt — where the turn answers", () => {
  it("leads from a tool to its answer leaf", () => {
    expect(answerPathAt(canonical, "query")).toEqual(["query_text_response"]);
  });

  it("answers where it stands when the node leads nowhere", () => {
    expect(answerPathAt(canonical, "query_text_response")).toEqual([]);
    expect(answerPathAt(canonical, "text_response")).toEqual([]);
  });

  it("never answers on a tool: a tool is a choice, not a destination", () => {
    expect(answerPathAt(authored, "research")).toEqual([]);
  });
});

describe("the hop budget", () => {
  it("matches the recursion limit the reference implementation uses", () => {
    expect(HOP_BUDGET).toBe(5);
  });
});
