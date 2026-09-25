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
  rule?: unknown;
}

const node = (over: NodeOverrides = {}) => ({
  id: over.id,
  name: over.name ?? "Node",
  description: over.description ?? null,
  instruction: over.instruction ?? null,
  is_branch: over.is_branch ?? false,
  is_root: over.is_root ?? false,
  ...(over.rule === undefined ? {} : { rule: over.rule }),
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

  it("accepts a node that carries a rule and keeps the rule as written", () => {
    const result = parsePresetGraph({
      nodes: {
        root: node({ name: "Root", is_branch: true, is_root: true }),
        a: node({
          name: "A",
          rule: { predicate: { kind: "query_contains", value: "budget" }, inputs: { limit: 5 } },
        }),
      },
      edges: [["root", "a"]],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(defined(result.graph.nodes.a).rule).toEqual({
      predicate: { kind: "query_contains", value: "budget" },
      inputs: { limit: 5 },
    });
  });

  it("accepts a rule that declares no inputs at all", () => {
    const result = parsePresetGraph({
      nodes: {
        root: node({ name: "Root", is_branch: true, is_root: true }),
        a: node({ name: "A", rule: { predicate: { kind: "always" } } }),
      },
      edges: [["root", "a"]],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(defined(result.graph.nodes.a).rule).toEqual({ predicate: { kind: "always" } });
  });

  it("leaves a node without a rule without one", () => {
    const result = parsePresetGraph(validGraph());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(defined(result.graph.nodes.a).rule).toBeUndefined();
  });

  it("validatePresetGraph reports the same verdict as parsePresetGraph", () => {
    expect(validatePresetGraph(validGraph()).ok).toBe(true);
    expect(validatePresetGraph(null).ok).toBe(false);
  });
});

describe("the options of a graph", () => {
  it("carries the switch into the graph", () => {
    // The option is part of the stored graph, so it travels with it: a preset
    // that says "no summary" has to still say it when the turn runs.
    const result = parsePresetGraph({ ...validGraph(), options: { summarise: false } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.graph.options?.summarise).toBe(false);
  });

  it("says nothing when the graph says nothing", () => {
    const result = parsePresetGraph(validGraph());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.graph.options).toBeUndefined();
  });

  it("refuses a switch it cannot read", () => {
    // A switch that says "yes" in a language the runtime does not understand
    // would be read as whatever the reader felt like, so the whole graph is
    // refused rather than run with a guess.
    const result = parsePresetGraph({ ...validGraph(), options: { summarise: "no" } });
    expect(codeOf(result)).toBe("invalid_option");
  });

  it("ignores an option it does not know", () => {
    // A preset saved by a newer version must still run here.
    const result = parsePresetGraph({ ...validGraph(), options: { teleport: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.graph.options).toBeUndefined();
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

  it("rejects a rule that names a predicate this runtime does not know", () => {
    const unknownKind = validGraph();
    unknownKind.nodes.a = { ...unknownKind.nodes.a, rule: { predicate: { kind: "vibes" } } };
    expect(codeOf(parsePresetGraph(unknownKind))).toBe("invalid_rule");

    // A known kind with its own field missing or of the wrong type is as
    // unusable as an unknown kind: the runtime cannot hold it either.
    const missingValue = validGraph();
    missingValue.nodes.a = {
      ...missingValue.nodes.a,
      rule: { predicate: { kind: "query_contains" } },
    };
    expect(codeOf(parsePresetGraph(missingValue))).toBe("invalid_rule");

    const wrongValueType = validGraph();
    wrongValueType.nodes.a = {
      ...wrongValueType.nodes.a,
      rule: { predicate: { kind: "query_contains", value: 7 } },
    };
    expect(codeOf(parsePresetGraph(wrongValueType))).toBe("invalid_rule");
  });

  it("rejects a rule whose inputs are not a map of named values", () => {
    const notAMap = validGraph();
    notAMap.nodes.a = {
      ...notAMap.nodes.a,
      rule: { predicate: { kind: "always" }, inputs: "limit=5" },
    };
    expect(codeOf(parsePresetGraph(notAMap))).toBe("invalid_rule");
  });

  it("rejects a node whose rule is not an object at all", () => {
    const notARule = validGraph();
    notARule.nodes.a = { ...notARule.nodes.a, rule: "always" };
    expect(codeOf(parsePresetGraph(notARule))).toBe("invalid_rule");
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
