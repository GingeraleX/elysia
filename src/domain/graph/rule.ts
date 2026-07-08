/**
 * rule.ts — what a rule is, and what it reads.
 *
 * A rule is a deterministic branch on a node of the preset graph: when the
 * predicate holds, that node's tool runs and the router is never asked.
 *
 * Upstream Elysia has the same idea and a different shape. There a rule is
 * *code* — a tool's `run_if_true(tree_data, client_manager, base_lm,
 * complex_lm)` returns `(rule_met, rule_tool_inputs)` — and the tree calls it
 * before each decision. Here a preset is *data* a tenant authored, so the
 * predicate has to be data too: a closed vocabulary the runtime can evaluate
 * without running anything the tenant wrote.
 *
 * That is why the vocabulary is small and why it reads only the turn's own
 * facts. A predicate that needed a model call would not be a rule — it would
 * be the router with extra steps — and a predicate that could read the tenant's
 * documents would be a hole in the sandbox.
 */

import type { RulePredicate, ToolRule } from "@enviria/contracts";
import { isRecord } from "../../shared/json-object";
import type { PresetGraph } from "./preset-validation";
import type { ToolName } from "./tool-registry";

/**
 * The turn's facts a rule's predicate reads.
 *
 * The same facts for every rule of a turn: the question as it was asked, and
 * what this deployment and this tenant can do. They are the turn's, not the
 * walk's — the walk adds to them the tools it has already run.
 */
export interface RuleFacts {
  /** The user's question, as it was asked. */
  query: string;
  /** Whether the turn has collections to search. */
  hasCollections: boolean;
  /** Whether the turn can search the internet. */
  webSearch: boolean;
}

/**
 * The turn's facts, and what the walk has done with them.
 *
 * `ranTools` is what makes a rule about *this* turn rather than about every
 * turn: "run the aggregate once the query has run" is a statement about the
 * order of the walk.
 */
export interface RuleState extends RuleFacts {
  /** The tools the turn has already run, in the order it ran them. */
  ranTools: readonly ToolName[];
}

/**
 * Whether a predicate holds for the state of a turn.
 *
 * The switch is exhaustive over the closed vocabulary: a predicate kind this
 * runtime does not know cannot be evaluated, and the preset validator rejects
 * one before it reaches here.
 */
export function evaluatePredicate(predicate: RulePredicate, state: RuleState): boolean {
  switch (predicate.kind) {
    case "always":
      return true;
    case "query_contains":
      return state.query.toLowerCase().includes(predicate.value.toLowerCase());
    case "collections_available":
      return state.hasCollections;
    case "web_search_available":
      return state.webSearch;
    case "tool_ran":
      return state.ranTools.some((tool) => tool === predicate.tool);
  }
}

/**
 * The rule a node carries, if it carries one.
 *
 * The node's own rule and nothing else: a rule belongs to the tool it decides,
 * so the walk asks each offered tool what it would do by itself.
 */
export function ruleOf(graph: PresetGraph, nodeId: string): ToolRule | undefined {
  return graph.nodes[nodeId]?.rule;
}

/**
 * Read a rule off untrusted JSON.
 *
 * Nothing when the value is not a rule: a preset that names a predicate this
 * runtime does not know is rejected at the door rather than stored as a rule
 * that would never fire. A rule that cannot be evaluated is the one thing a
 * rule must not be — a silent no-op would read, to the tenant who authored it
 * and to the reader who sees the turn, exactly like a rule that did not hold.
 *
 * The rule that comes back is the rule that was written: the same predicate,
 * the same inputs, with nothing else carried over.
 */
export function parseRule(value: unknown): ToolRule | undefined {
  if (!isRecord(value)) return undefined;
  const predicate = parsePredicate(value.predicate);
  if (!predicate) return undefined;
  // A rule may declare no inputs at all: that is a rule with nothing to say
  // to its tool, not a broken rule.
  if (value.inputs === undefined || value.inputs === null) return { predicate };
  const inputs = parseInputs(value.inputs);
  if (!inputs) return undefined;
  return { predicate, inputs };
}

/**
 * Read a predicate off untrusted JSON.
 *
 * The kinds are the closed vocabulary of `RulePredicate`, one by one: a kind
 * that is not one of them, or a kind whose own field is missing or the wrong
 * type, is not a predicate this runtime can hold.
 */
function parsePredicate(value: unknown): RulePredicate | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case "always":
      return { kind: "always" };
    case "query_contains":
      return typeof value.value === "string"
        ? { kind: "query_contains", value: value.value }
        : undefined;
    case "collections_available":
      return { kind: "collections_available" };
    case "web_search_available":
      return { kind: "web_search_available" };
    case "tool_ran":
      return typeof value.tool === "string" ? { kind: "tool_ran", tool: value.tool } : undefined;
    default:
      return undefined;
  }
}

/**
 * Read the inputs a rule gives its tool.
 *
 * Nothing when what the rule declares is not a map: the inputs are a bag of
 * named values, and a bag that is not a bag is not a bag.
 */
function parseInputs(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  return { ...value };
}
