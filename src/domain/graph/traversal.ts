/**
 * traversal.ts — the vocabulary of a walk over a preset graph.
 *
 * A preset stores a tree; the turn walks it. This module is the pure half of
 * that walk: what a node is, which tools a node offers, and where the turn
 * answers when a node offers none. Nothing here talks to Weaviate, to a model
 * or to a socket — the traversal stage owns those, and asks this module what
 * the graph looks like.
 *
 * The three node shapes the walk knows:
 *
 *   - a **decision point** — a node that leads somewhere. The router chooses
 *     among the tools it can reach;
 *   - a **tool** — a node the registry knows. Running it is a hop;
 *   - an **end** — a node that leads nowhere. The turn answers there.
 *
 * A node that groups other nodes (a bucket) is transparent to the walk: the
 * tools under it are offered, and the path that reaches them says which way
 * the walk went. That keeps the graph a tree of decisions while the router
 * only ever chooses between *tools* — the one thing it knows how to run.
 */

import { toolRegistry, type ToolName, type ToolRegistry } from "./tool-registry";
import type { PresetGraph } from "./preset-validation";

/**
 * How many hops one turn may take.
 *
 * Upstream's tree bounds a run with `recursion_limit` (five, in
 * `elysia/tree/tree.py`); this is the same bound, counted in hops — one hop
 * is one tool the turn ran. Without it a graph that leads back on itself would
 * keep the turn alive for as long as the model keeps choosing.
 */
export const HOP_BUDGET = 5;

/**
 * How many times one turn may retry after a tool failed.
 *
 * A tool that fails is not the end of the turn: the walk may ask the router
 * again, with the failure in front of it, and take another road. But a tool
 * that fails for the same reason every time must not be tried for ever, so
 * the number of retries is stated rather than left to the walk's mood.
 *
 * One retry: enough for the router to take a different road, few enough that a
 * turn cannot spend its life on a tool that does not work.
 */
export const RETRY_BUDGET = 1;

/** A node of the graph, as the walk sees it. */
export interface TraversalNode {
  id: string;
  /** The tool this node runs, when it is one. */
  tool: ToolName | null;
  /** The nodes this one leads to, in edge order. */
  children: string[];
  /** True when the walk stops here: the node leads nowhere. */
  end: boolean;
}

/** One choice the router can make at a decision point. */
export interface TraversalOption {
  /** The tool this option runs. */
  tool: ToolName;
  /**
   * The structural path from the decision node to the tool, exclusive of the
   * decision node: `["aggregate"]` when the tool is a direct child,
   * `["research", "query"]` when it hangs under a bucket.
   *
   * The path is what the walk emits as edges, so the flow view shows the way
   * the turn actually went and not only the node it landed on.
   */
  path: string[];
}

/** The nodes a node leads to, in the order the graph stores its edges. */
export function childrenOf(graph: PresetGraph, nodeId: string): string[] {
  const children: string[] = [];
  for (const [from, to] of graph.edges) {
    if (from === nodeId) children.push(to);
  }
  return children;
}

/**
 * The node the walk starts at.
 *
 * A graph has exactly one root — the preset validator says so — and the walk
 * starts there, whatever the root is called.
 */
export function rootNodeId(graph: PresetGraph): string | null {
  for (const [id, node] of Object.entries(graph.nodes)) {
    if (node.is_root) return id;
  }
  return null;
}

/** What a node is, from the walk's point of view. */
export function describeNode(
  graph: PresetGraph,
  nodeId: string,
  registry: ToolRegistry = toolRegistry,
): TraversalNode {
  const children = childrenOf(graph, nodeId);
  return {
    id: nodeId,
    tool: registry.isToolName(nodeId) ? nodeId : null,
    children,
    end: children.length === 0,
  };
}

/**
 * The tools a node offers, with the path that reaches each of them.
 *
 * A tool child is offered directly. A child that groups other nodes is a
 * bucket: the walk steps into it and offers the tools underneath, so the
 * router still chooses between tools and never between buckets.
 *
 * An answer node is never offered: it is where the walk stops, not a choice.
 */
export function optionsAt(
  graph: PresetGraph,
  nodeId: string,
  registry: ToolRegistry = toolRegistry,
): TraversalOption[] {
  const options: TraversalOption[] = [];
  const visited = new Set<string>();

  const walk = (id: string, path: string[]): void => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const child of childrenOf(graph, id)) {
      if (registry.isToolName(child)) {
        options.push({ tool: child, path: [...path, child] });
        continue;
      }
      walk(child, [...path, child]);
    }
  };

  walk(nodeId, []);
  return options;
}

/**
 * The path from a node to the leaf the turn answers on.
 *
 * Empty when the node leads nowhere: the turn answers where it stands. A tool
 * is never a destination — it is a choice — so the path only ever runs through
 * answer nodes.
 */
export function answerPathAt(
  graph: PresetGraph,
  nodeId: string,
  registry: ToolRegistry = toolRegistry,
): string[] {
  for (const child of childrenOf(graph, nodeId)) {
    if (registry.isToolName(child)) continue;
    if (childrenOf(graph, child).length === 0) return [child];
    const deeper = answerPathAt(graph, child, registry);
    if (deeper.length > 0) return [child, ...deeper];
  }
  return [];
}
