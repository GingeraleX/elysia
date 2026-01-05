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
  isToolEnabledFor,
  registeredTools,
  type RegistryOptions,
  type ToolName,
} from "./ToolRegistry";
import type { GraphNode, GraphPayload } from "./turnGraph";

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
  | "internalBusinessData"
  | "recoveredNonJson"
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
  locale: Locale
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

  for (const spec of registeredTools(opts)) {
    // A tool this user disabled is not offered to the agent, so it must not
    // appear in the available graph either — the picture has to match what the
    // router can actually pick.
    if (!isToolEnabledFor(opts.userId, spec.id)) continue;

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
