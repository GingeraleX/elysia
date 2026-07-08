/**
 * rule-stage.ts — the branch that is decided before the model is asked.
 *
 * A rule on a node of the preset graph is a deterministic branch: when its
 * predicate holds, that node's tool runs and the router is never consulted for
 * that decision. The stage is what the walk asks before it asks the model.
 *
 * It is a port, like the router itself: the walk knows that a rule may decide
 * a hop and that the rule's inputs go to the tool, and it knows nothing else
 * about how a rule is held. The vocabulary — what a predicate may read — lives
 * in `domain/graph/rule.ts`, and the reason the reader sees is resolved through
 * the locale, so the panel says in the reader's language that the branch was
 * taken rather than chosen.
 *
 * Upstream's rules are *code* (`run_if_true`) and are checked before each
 * decision; upstream then asks the model anyway and runs the rule's tool on top
 * of its answer. Here the rule replaces the question: the router is not asked
 * at all, because a branch that is decided deterministically and then asked
 * about anyway is not a branch.
 */

import { reasoningText } from "../../../domain/graph/graph-model";
import {
  evaluatePredicate,
  ruleOf,
  type RuleFacts,
  type RuleState,
} from "../../../domain/graph/rule";
import type { PresetGraph } from "../../../domain/graph/preset-validation";
import type { ToolName } from "../../../domain/graph/tool-registry";
import type { TraversalOption } from "../../../domain/graph/traversal";
import type { Locale } from "../../../domain/locales/types";

/** What the rule stage is asked at a decision point. */
export interface RuleRequest {
  /** The graph the walk follows. */
  graph: PresetGraph;
  /**
   * The tools the node offers, in edge order.
   *
   * The walk's own list, not one the stage recomputes: the walk has already
   * narrowed it to the tools this deployment can run, and a rule must not be
   * able to send the walk to a tool that cannot run.
   */
  options: readonly TraversalOption[];
  /** The tools the walk has already run this turn. */
  ranTools: readonly ToolName[];
}

/** A rule that holds, and what it decides. */
export interface MetRule {
  /** The tool the rule sends the walk to. */
  tool: ToolName;
  /**
   * The path from the decision node to the tool.
   *
   * The same path the router's choice would have taken: a rule decides *which*
   * tool, not which way round the graph is walked.
   */
  path: string[];
  /** The inputs the tool takes when the rule holds. */
  inputs: Record<string, unknown>;
  /** Why the rule decided, in the reader's language. */
  reasoning: string;
}

/** The rule stage, as the walk sees it. */
export type RuleStage = (request: RuleRequest) => MetRule | undefined;

export interface RuleStageDeps {
  /** The reader's locale — the rule's reason is resolved through it. */
  locale: Locale;
  /** The turn's facts the predicates read. */
  facts: RuleFacts;
}

/**
 * The rule stage for one turn.
 *
 * The offered tools are read in edge order and the first rule that holds
 * decides, so the same graph and the same turn always take the same branch:
 * a rule that depends on the order of a hash is not a rule.
 */
export function ruleStage(deps: RuleStageDeps): RuleStage {
  const { locale, facts } = deps;

  return ({ graph, options, ranTools }): MetRule | undefined => {
    const state: RuleState = { ...facts, ranTools };
    for (const option of options) {
      const rule = ruleOf(graph, option.tool);
      if (!rule) continue;
      if (!evaluatePredicate(rule.predicate, state)) continue;
      return {
        tool: option.tool,
        path: [...option.path],
        inputs: rule.inputs ?? {},
        reasoning: reasoningText("ruleFired", locale),
      };
    }
    return undefined;
  };
}
