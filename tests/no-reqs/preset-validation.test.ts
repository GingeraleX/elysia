/**
 * presetValidation.test.ts — what makes a preset executable.
 *
 * Offline: the validator is a pure function over untrusted JSON, so every rule
 * (one root, no loops, one parent, reachable, branches lead somewhere) is
 * assertable without Weaviate — and the canonical preset, which is synthesised
 * from the tool registry, is validated with the same rules it enforces on
 * tenant-authored graphs.
 */

import { describe, it, expect } from "bun:test";
import {
  CANONICAL_PRESET_ID,
  MAX_PRESET_NODES,
  PRESET_SCHEMA_VERSION,
  canonicalPreset,
  parsePresetGraph,
  validatePresetGraph,
} from "../../src/domain/graph/preset-validation";
import { defined } from "../support/narrow";

interface NodeOverrides {
  name?: string;
  description?: string | null;
  instruction?: string | null;
  is_branch?: boolean;
  is_root?: boolean;
  id?: string;
}

const node = (over: NodeOverrides = {}) => ({
  id: over.id,
  name: over.name ?? "Node",
  description: over.description ?? null,
  instruction: over.instruction ?? null,
  is_branch: over.is_branch ?? false,
  is_root: over.is_root ?? false,
});

/** root → answer. The smallest graph that should be accepted. */
const validGraph = () => ({
  nodes: {
    root: node({ name: "Root", is_branch: true, is_root: true }),
    a: node({ name: "A" }),
  },
  edges: [["root", "a"]],
});

const codeOf = (result: ReturnType<typeof parsePresetGraph>): string | undefined =>
  result.ok ? undefined : result.issues[0]?.code;

describe("parsePresetGraph — accepted shapes", () => {
  it("accepts a single root leading to an answer", () => {
    const result = parsePresetGraph(validGraph());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.graph.nodes)).toEqual(["root", "a"]);
    expect(result.graph.edges).toEqual([["root", "a"]]);
  });

  it("normalises node ids to their key and fills absent optional fields", () => {
    const result = parsePresetGraph({
      nodes: {
        root: { name: "Root", is_branch: true, is_root: true },
        a: { name: "A", is_branch: false, is_root: false },
      },
      edges: [["root", "a"]],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(defined(result.graph.nodes.root).id).toBe("root");
    expect(defined(result.graph.nodes.root).description).toBeNull();
    expect(defined(result.graph.nodes.root).instruction).toBeNull();
  });

  it("accepts the canonical preset built from ToolRegistry", () => {
    // The rule-checker must accept the graph the pipeline actually emits,
    // otherwise every tenant-authored preset would be more permissive than the
    // built-in one.
    const canonical = canonicalPreset("en");
    expect(canonical.id).toBe(CANONICAL_PRESET_ID);
    expect(canonical.schema_version).toBe(PRESET_SCHEMA_VERSION);
    expect(defined(canonical.graph.nodes.root).is_root).toBe(true);
    const result = parsePresetGraph(canonical.graph);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues).toEqual([]);
  });

  it("validatePresetGraph reports the same verdict as parsePresetGraph", () => {
    expect(validatePresetGraph(validGraph()).ok).toBe(true);
    expect(validatePresetGraph(null).ok).toBe(false);
  });
});

describe("parsePresetGraph — rejected shapes", () => {
  it("rejects anything that is not an object", () => {
    for (const bad of [null, undefined, 42, "graph", []]) {
      expect(codeOf(parsePresetGraph(bad))).toBe("empty");
    }
  });

  it("rejects an empty node set or a missing edge list", () => {
    expect(codeOf(parsePresetGraph({ nodes: {}, edges: [] }))).toBe("empty");
    expect(codeOf(parsePresetGraph({ nodes: validGraph().nodes }))).toBe("invalid_edge");
    expect(codeOf(parsePresetGraph({ nodes: validGraph().nodes, edges: "nope" }))).toBe(
      "invalid_edge",
    );
  });

  it("rejects a graph larger than the cap", () => {
    const nodes: Record<string, unknown> = {};
    for (let i = 0; i <= MAX_PRESET_NODES; i++) {
      nodes[`n${i}`] = { name: `N${i}`, is_branch: false, is_root: i === 0 };
    }
    expect(codeOf(parsePresetGraph({ nodes, edges: [] }))).toBe("too_large");
  });

  it("rejects a node without a name, with a mismatched id, or with bad flags", () => {
    const noName = validGraph();
    noName.nodes.a = { ...noName.nodes.a, name: "   " };
    expect(codeOf(parsePresetGraph(noName))).toBe("invalid_node");

    const wrongId = validGraph();
    wrongId.nodes.a = { ...wrongId.nodes.a, id: "other" };
    expect(codeOf(parsePresetGraph(wrongId))).toBe("invalid_node");

    // Built as a body, not as a graph: `is_branch` is the string "yes", which no
    // typed graph can hold. That is exactly how an untrusted body arrives, and
    // `parsePresetGraph` takes `unknown` — so this needs no directive.
    const badFlags = {
      ...validGraph(),
      nodes: { ...validGraph().nodes, a: { ...validGraph().nodes.a, is_branch: "yes" } },
    };
    expect(codeOf(parsePresetGraph(badFlags))).toBe("invalid_node");
  });

  it("requires exactly one root", () => {
    const none = validGraph();
    none.nodes.root = { ...none.nodes.root, is_root: false };
    expect(codeOf(parsePresetGraph(none))).toBe("root_count");

    const two = validGraph();
    two.nodes.a = { ...two.nodes.a, is_root: true };
    expect(codeOf(parsePresetGraph(two))).toBe("root_count");
  });

  it("rejects an edge whose endpoint does not exist", () => {
    expect(
      codeOf(
        parsePresetGraph({
          nodes: validGraph().nodes,
          edges: [["root", "ghost"]],
        }),
      ),
    ).toBe("unknown_endpoint");
  });

  it("rejects a repeated edge and a malformed pair", () => {
    expect(
      codeOf(
        parsePresetGraph({
          nodes: validGraph().nodes,
          edges: [
            ["root", "a"],
            ["root", "a"],
          ],
        }),
      ),
    ).toBe("duplicate_edge");

    expect(codeOf(parsePresetGraph({ nodes: validGraph().nodes, edges: [["root"]] }))).toBe(
      "invalid_edge",
    );
  });

  it("rejects a loop", () => {
    const loop = {
      nodes: {
        root: node({ name: "Root", is_branch: true, is_root: true }),
        a: node({ name: "A", is_branch: true }),
        b: node({ name: "B", is_branch: true }),
      },
      edges: [
        ["root", "a"],
        ["a", "b"],
        ["b", "a"],
      ],
    };
    expect(codeOf(parsePresetGraph(loop))).toBe("cycle");
  });

  it("rejects an edge into the root", () => {
    expect(
      codeOf(
        parsePresetGraph({
          nodes: {
            ...validGraph().nodes,
            orphan: node({ name: "Orphan" }),
          },
          edges: [
            ["root", "a"],
            ["orphan", "root"],
          ],
        }),
      ),
    ).toBe("incoming_to_root");
  });

  it("rejects a node with two parents", () => {
    expect(
      codeOf(
        parsePresetGraph({
          nodes: {
            root: node({ name: "Root", is_branch: true, is_root: true }),
            a: node({ name: "A", is_branch: true }),
            b: node({ name: "B", is_branch: true }),
            leaf: node({ name: "Leaf" }),
          },
          edges: [
            ["root", "a"],
            ["root", "b"],
            ["a", "leaf"],
            ["b", "leaf"],
          ],
        }),
      ),
    ).toBe("multiple_parents");
  });

  it("rejects a node the traversal can never reach", () => {
    expect(
      codeOf(
        parsePresetGraph({
          nodes: {
            root: node({ name: "Root", is_branch: true, is_root: true }),
            a: node({ name: "A" }),
            island: node({ name: "Island" }),
          },
          edges: [["root", "a"]],
        }),
      ),
    ).toBe("unreachable");
  });

  it("rejects a branch that leads nowhere and an answer that continues", () => {
    expect(
      codeOf(
        parsePresetGraph({
          nodes: {
            root: node({ name: "Root", is_branch: true, is_root: true }),
            dead: node({ name: "Dead", is_branch: true }),
          },
          edges: [["root", "dead"]],
        }),
      ),
    ).toBe("branch_structure");

    expect(
      codeOf(
        parsePresetGraph({
          nodes: {
            root: node({ name: "Root", is_branch: true, is_root: true }),
            answer: node({ name: "Answer" }),
            after: node({ name: "After" }),
          },
          edges: [
            ["root", "answer"],
            ["answer", "after"],
          ],
        }),
      ),
    ).toBe("branch_structure");
  });
});
