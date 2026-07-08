/**
 * rule.test.ts — the vocabulary of a rule.
 *
 * A rule is a predicate over the turn's state. Upstream's rules are *code* — a
 * tool's `run_if_true(tree_data, client_manager, base_lm, complex_lm)` — and a
 * tenant's preset here is *data*, so the predicate has to be data too.
 *
 * That is why the vocabulary is closed and small: a predicate the runtime
 * cannot evaluate would sit on a node doing nothing, and the turn would look as
 * though the rule had simply never fired. This file pins what each predicate
 * reads, and — as much as what it reads — what it does not.
 */

import { describe, expect, it } from "bun:test";
import { evaluatePredicate, ruleOf, type RuleState } from "../../src/domain/graph/rule";
import type { PresetGraph } from "../../src/domain/graph/preset-validation";
import type { ToolRule } from "@enviria/contracts";

const state = (over: Partial<RuleState> = {}): RuleState => ({
  query: "how many incidents last quarter",
  hasCollections: true,
  webSearch: false,
  ranTools: [],
  ...over,
});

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
  edges: [string, string][] = [],
): PresetGraph => ({ nodes, edges });

describe("the rule predicates", () => {
  it("always holds", () => {
    expect(evaluatePredicate({ kind: "always" }, state())).toBe(true);
  });

  it("query_contains holds on the question, whatever its case", () => {
    expect(evaluatePredicate({ kind: "query_contains", value: "INCIDENTS" }, state())).toBe(true);
  });

  it("query_contains does not hold on a question that does not contain it", () => {
    expect(evaluatePredicate({ kind: "query_contains", value: "revenue" }, state())).toBe(false);
  });

  it("query_contains reads the question alone, not what the tools found", () => {
    // The tools' output is a different string from the question: a predicate
    // that read it would be reading something it does not say it reads.
    expect(
      evaluatePredicate({ kind: "query_contains", value: "incident" }, state({ query: "" })),
    ).toBe(false);
  });

  it("collections_available holds only when the turn has collections", () => {
    expect(evaluatePredicate({ kind: "collections_available" }, state())).toBe(true);
    expect(
      evaluatePredicate({ kind: "collections_available" }, state({ hasCollections: false })),
    ).toBe(false);
  });

  it("web_search_available holds only when the turn can search the internet", () => {
    expect(evaluatePredicate({ kind: "web_search_available" }, state())).toBe(false);
    expect(evaluatePredicate({ kind: "web_search_available" }, state({ webSearch: true }))).toBe(
      true,
    );
  });

  it("tool_ran holds only for a tool the turn has already run", () => {
    expect(evaluatePredicate({ kind: "tool_ran", tool: "query" }, state())).toBe(false);
    expect(
      evaluatePredicate({ kind: "tool_ran", tool: "query" }, state({ ranTools: ["query"] })),
    ).toBe(true);
  });

  it("tool_ran does not hold for a tool the turn has not run", () => {
    expect(
      evaluatePredicate({ kind: "tool_ran", tool: "aggregate" }, state({ ranTools: ["query"] })),
    ).toBe(false);
  });
});

describe("the rule on a node", () => {
  it("is the node's own", () => {
    const preset = graphOf({
      root: node("root", true),
      query: node("query", true, { predicate: { kind: "always" } }),
    });

    expect(ruleOf(preset, "query")).toEqual({ predicate: { kind: "always" } });
  });

  it("is nothing on a node that declares none", () => {
    const preset = graphOf({ root: node("root", true) });
    expect(ruleOf(preset, "root")).toBeUndefined();
    expect(ruleOf(preset, "a-node-that-is-not-there")).toBeUndefined();
  });
});
