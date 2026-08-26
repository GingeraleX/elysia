/**
 * graphModel — the canonical flow-view graph, driven by ToolRegistry.
 *
 * This replaces the visited-only projection and the duplicate `TOOL_LABELS` map
 * that used to be assembled inline in the WebSocket handler. One service now
 * owns the graph half of the protocol:
 *
 *   - the complete *available* graph for a turn (root → every registered tool →
 *     each retrieval tool's answer leaf), built before execution and emitted once;
 *   - node labels resolved through the locale resources, so a node name is never
 *     hardcoded English in a non-English UI;
 *   - the leaf-id convention the traversal edges share.
 *
 * Decision reasoning is deliberately NOT stored on nodes: it belongs on the
 * traversal edges the handler emits at runtime (see `EdgePayload`). A node's
 * `description` carries only the authored tool docstring from `TOOL_SPECS`, so
 * the graph is a stable picture of what *could* run, not of what did.
 */

import { getMessage, type Locale } from "../locales";
import {
  toolRegistry,
  type RegistryOptions,
  type ToolName,
  type ToolRegistry,
} from "./tool-registry";
import type { GraphNode, GraphPayload, PresetOptions } from "@enviria/contracts";

/**
 * The node id a tool's answer hangs off.
 *
 * `text_response` answers on its own node — the tool *is* the leaf — while every
 * retrieval tool splits into `<tool>` and `<tool>_text_response`. The available
 * graph and its traversal edges share this convention, so the flow view lines up.
 */
export const leafNodeId = (tool: string): string =>
  tool === "text_response" ? "text_response" : `${tool}_text_response`;

/**
 * Reasoning keys the intent router can emit in place of a hardcoded string.
 * Each resolves through `graph.reasoning.<key>` in the locale resources.
 */
export type GraphReasoningKey =
  | "aggregateKeyword"
  | "visualizeKeyword"
  | "tableRequest"
  | "ticketRetrieval"
  | "productRetrieval"
  | "documentRetrieval"
  | "threadRetrieval"
  | "messageRetrieval"
  | "noCollections"
  | "identityGreeting"
  | "conversationalMeta"
  | "explicitWeb"
  /**
   * The router proposed the internet for a question that did not earn it.
   *
   * The branch was refused and the documents took the turn, so the reader is
   * told the system decided — not that the model chose.
   */
  | "webNotRequested"
  /**
   * The documents had nothing about the question, so the turn looked on the
   * web.
   *
   * The reader did not ask for the internet: the corpus was tried first, and
   * the second route is what the turn took when it came back empty.
   */
  | "webEscalation"
  | "internalBusinessData"
  | "recoveredNonJson"
  /** The question leans on an earlier turn, so the conversation is the source. */
  | "conversationRecall"
  /**
   * A rule decided the hop, so the model was never asked.
   *
   * The rule is deterministic, so the reader is told the branch was taken
   * rather than chosen — the difference between "the model picked this" and
   * "the graph said so".
   */
  | "ruleFired"
  | "fallbackDocuments"
  | "fallbackDefault";

/** Localized label for the root decision node. */
export const rootLabel = (locale: Locale): string => getMessage(locale, "graph.root");

/** Localized label for a tool node. */
export const toolNodeLabel = (tool: string, locale: Locale): string =>
  getMessage(locale, `graph.tools.${tool}`);

/** Localized label for a tool's answer leaf: "{tool label} {answer suffix}". */
export const leafLabel = (tool: string, locale: Locale): string =>
  `${toolNodeLabel(tool, locale)} ${getMessage(locale, "graph.answerSuffix")}`;

/** Resolve a router reasoning key to its localized text. */
export const reasoningText = (key: GraphReasoningKey, locale: Locale): string =>
  getMessage(locale, `graph.reasoning.${key}`);

export interface GraphBuildOptions extends RegistryOptions {
  /** Per-user opt-outs (POST /tools/:user_id/remove) hide a tool from the graph. */
  userId?: string;
}

/**
 * Re-label a stored preset graph in the reader's locale.
 *
 * A preset persists the node names its author typed, which is right for the
 * tenant's own custom nodes but wrong for the nodes this codebase owns: a
 * preset authored in English must not force English labels on an Italian
 * reader, exactly as `buildAvailableGraph` localizes them. So the well-known ids
 * (root, tools, answer leaves) are re-resolved through the locale resources,
 * while anything the tenant invented keeps its authored name.
 *
 * Structured to avoid an import cycle: the graph is taken by shape, so
 * `presetValidation` can hand its own `PresetGraph` in without this module
 * having to know about presets.
 */
export function localizePresetGraph(
  graph: { nodes: Record<string, GraphNode>; edges: [string, string][]; options?: PresetOptions },
  locale: Locale,
  registry: ToolRegistry = toolRegistry,
): { nodes: Record<string, GraphNode>; edges: [string, string][]; options?: PresetOptions } {
  const nodes: Record<string, GraphNode> = {};

  for (const [id, node] of Object.entries(graph.nodes)) {
    if (id === "root") {
      nodes[id] = { ...node, name: rootLabel(locale) };
      continue;
    }
    if (registry.isToolName(id)) {
      nodes[id] = {
        ...node,
        name: toolNodeLabel(id, locale),
        // The docstring is the authored contract the router reads, so it is
        // never paraphrased per locale.
        description: registry.spec(id).description,
      };
      continue;
    }
    const base = id.endsWith("_text_response") ? id.slice(0, -"_text_response".length) : "";
    if (registry.isToolName(base)) {
      nodes[id] = { ...node, name: leafLabel(base, locale) };
      continue;
    }
    // A tenant's own node: their label, their language.
    nodes[id] = { ...node };
  }

  return {
    nodes,
    edges: graph.edges.map(([from, to]): [string, string] => [from, to]),
    // The options are not localized — they are switches, not words — but they
    // belong to the graph, so they travel with it.
    ...(graph.options ? { options: graph.options } : {}),
  };
}

/**
 * Narrow a preset graph to the tools this turn may actually run.
 *
 * The canonical preset describes what the tree *may* contain; a deployment
 * without ERP (or without collections, or SearXNG) must not draw branches the
 * walk can never take. Tool nodes and their answer leaves go when the tool is
 * not offered, edges touching them go with them, and a tenant node left
 * orphaned by a removal is pruned so the picture stays reachable from the
 * root. Anything the tenant invented under a live tool is kept, as are the
 * graph's options.
 */
export function narrowGraphToTools(
  graph: { nodes: Record<string, GraphNode>; edges: [string, string][]; options?: PresetOptions },
  tools: readonly ToolName[],
  registry: ToolRegistry = toolRegistry,
): { nodes: Record<string, GraphNode>; edges: [string, string][]; options?: PresetOptions } {
  const keep = new Set<string>(["root", ...tools]);
  for (const tool of tools) {
    for (const outcome of registry.spec(tool).outcomes) keep.add(outcome);
  }
  const nodes: Record<string, GraphNode> = {};
  for (const [id, node] of Object.entries(graph.nodes)) {
    const base = id.endsWith("_text_response") ? id.slice(0, -"_text_response".length) : "";
    const owned = registry.isToolName(id) || registry.isToolName(base);
    if (!owned || keep.has(id)) nodes[id] = node;
  }
  let edges = graph.edges.filter(([from, to]) => from in nodes && to in nodes);
  const reachable = new Set<string>(["root"]);
  const queue = ["root"];
  for (const current of queue) {
    for (const [from, to] of edges) {
      if (from === current && !reachable.has(to)) {
        reachable.add(to);
        queue.push(to);
      }
    }
  }
  for (const id of Object.keys(nodes)) {
    if (!reachable.has(id)) delete nodes[id];
  }
  edges = edges.filter(([from, to]) => reachable.has(from) && reachable.has(to));
  return { nodes, edges, ...(graph.options ? { options: graph.options } : {}) };
}

/**
 * The complete graph the agent could traverse this turn, built before execution.
 *
 * Shape: `root → tool` for every registered tool, plus `tool → tool_text_response`
 * for each retrieval tool. `text_response` is its own leaf, so it contributes a
 * single `root → text_response` edge. Node names are localized, node descriptions
 * are the authored tool docstrings, and the root/branch flags let the frontend
 * lay the graph out without re-deriving the structure.
 */
export function buildAvailableGraph(
  opts: GraphBuildOptions,
  locale: Locale,
  registry: ToolRegistry = toolRegistry,
): GraphPayload {
  const nodes: Record<string, GraphNode> = {
    root: {
      id: "root",
      name: rootLabel(locale),
      description: null,
      instruction: null,
      is_branch: true,
      is_root: true,
    },
  };
  const edges: [string, string][] = [];

  for (const spec of registry.registered(opts)) {
    // A tool this user disabled is not offered to the agent, so it must not
    // appear in the available graph either — the picture has to match what the
    // router can actually pick.
    if (!registry.isToolName(spec.id)) continue;
    if (!registry.isEnabledFor(opts.userId, spec.id)) continue;

    const tool: ToolName = spec.id;
    nodes[tool] = {
      id: tool,
      name: toolNodeLabel(tool, locale),
      description: spec.description,
      instruction: null,
      is_branch: tool !== "text_response",
      is_root: false,
    };
    edges.push(["root", tool]);

    if (tool !== "text_response") {
      const leaf = leafNodeId(tool);
      nodes[leaf] = {
        id: leaf,
        name: leafLabel(tool, locale),
        description: null,
        instruction: null,
        is_branch: false,
        is_root: false,
      };
      edges.push([tool, leaf]);
    }
  }

  return { nodes, edges };
}
