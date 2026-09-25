/**
 * Preset graph model and validation.
 *
 * A preset is a decision-tree shape a tenant authored: the nodes the router may
 * choose between, and the structural edges between them. Everything here is
 * pure — no Weaviate, no request objects — so the rules that decide whether a
 * graph is executable can be tested without a stack.
 *
 * The canonical preset is synthesised from `ToolRegistry` rather than stored.
 * Storing it would freeze two things that must not be frozen: the tool set
 * (which follows the deployment) and the node labels (which follow the
 * reader's locale). `preset_id: "canonical"` therefore always resolves to the
 * graph this process can actually run.
 */

import type { Locale } from "../locales";
import { getMessage } from "../locales";
import { buildAvailableGraph } from "./graph-model";
import { parseRule } from "./rule";
import { parsePresetOptions } from "./preset-options";
import { isRecord } from "../../shared/json-object";
import type { GraphNode, PresetGraph } from "@enviria/contracts";

/** The reserved id of the synthesised preset. Never a stored row. */
export const CANONICAL_PRESET_ID = "canonical";

/** Shape version written to every stored preset. */
export const PRESET_SCHEMA_VERSION = 1;

/** A graph larger than this is a mistake, not a configuration. */
export const MAX_PRESET_NODES = 200;

/**
 * The structural half of a graph — what a preset stores.
 *
 * The shape is `GraphPayload` from the contract (the canvas renders the same
 * graph); the name stays because a preset is the *stored*, validated form of it.
 */
export type { PresetGraph } from "@enviria/contracts";

/**
 * Why a graph was rejected. Codes are the contract: the editor localizes them,
 * and the API returns them alongside a localized generic message.
 */
export type PresetValidationCode =
  | "empty"
  | "too_large"
  | "invalid_node"
  | "invalid_rule"
  | "invalid_option"
  | "invalid_edge"
  | "root_count"
  | "unknown_endpoint"
  | "incoming_to_root"
  | "duplicate_edge"
  | "multiple_parents"
  | "cycle"
  | "unreachable"
  | "branch_structure";

export interface PresetValidationIssue {
  code: PresetValidationCode;
  /** Technical detail for logs and the API, not user-facing prose. */
  detail: string;
}

export type PresetParseResult =
  { ok: true; graph: PresetGraph; issues: [] } | { ok: false; issues: PresetValidationIssue[] };

/**
 * Turn untrusted JSON into a graph, or explain why it is not one.
 *
 * Structural checks come before graph-theoretic ones so the first error is
 * always the actionable one: a caller who forgot `is_root` should be told that,
 * not that every node is unreachable.
 */
export function parsePresetGraph(input: unknown): PresetParseResult {
  const issues: PresetValidationIssue[] = [];
  const fail = (code: PresetValidationCode, detail: string): PresetParseResult => ({
    ok: false,
    issues: [...issues, { code, detail }],
  });

  if (!isRecord(input)) return fail("empty", "graph must be an object with nodes and edges");

  const rawNodes = input.nodes;
  const rawEdges = input.edges;
  if (!isRecord(rawNodes) || Object.keys(rawNodes).length === 0) {
    return fail("empty", "graph.nodes must be a non-empty object");
  }
  if (!Array.isArray(rawEdges)) {
    return fail("invalid_edge", "graph.edges must be an array of [from, to] pairs");
  }
  if (Object.keys(rawNodes).length > MAX_PRESET_NODES) {
    return fail("too_large", `graph has more than ${MAX_PRESET_NODES} nodes`);
  }

  // ── Options: how the turn behaves under this graph ───────────────────────
  // Read before the nodes, because a switch that cannot be read is a mistake
  // about the whole graph rather than about one node.
  const options = parsePresetOptions(input.options);
  if (!options.ok) return fail("invalid_option", options.detail);

  // ── Nodes ────────────────────────────────────────────────────────────────
  const nodes: Record<string, GraphNode> = {};
  for (const [key, raw] of Object.entries(rawNodes)) {
    if (!key.trim() || !isRecord(raw)) {
      return fail("invalid_node", `node "${key}" must be an object`);
    }
    if (raw.id !== undefined && raw.id !== key) {
      return fail("invalid_node", `node "${key}" declares id "${String(raw.id)}"`);
    }
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) return fail("invalid_node", `node "${key}" has no name`);

    const description =
      raw.description === undefined || raw.description === null
        ? null
        : typeof raw.description === "string"
          ? raw.description
          : undefined;
    const instruction =
      raw.instruction === undefined || raw.instruction === null
        ? null
        : typeof raw.instruction === "string"
          ? raw.instruction
          : undefined;
    if (description === undefined) {
      return fail("invalid_node", `node "${key}" has a non-string description`);
    }
    if (instruction === undefined) {
      return fail("invalid_node", `node "${key}" has a non-string instruction`);
    }
    if (typeof raw.is_branch !== "boolean" || typeof raw.is_root !== "boolean") {
      return fail("invalid_node", `node "${key}" must declare is_branch and is_root`);
    }

    // A rule is optional, and a rule that is not one is a mistake: it would
    // sit on the node doing nothing, and the turn would look as though the
    // rule had simply never held.
    let rule: GraphNode["rule"];
    if (raw.rule !== undefined && raw.rule !== null) {
      const parsed = parseRule(raw.rule);
      if (!parsed) {
        return fail("invalid_rule", `node "${key}" has a rule that is not a rule`);
      }
      rule = parsed;
    }

    nodes[key] = {
      id: key,
      name,
      description,
      instruction,
      is_branch: raw.is_branch,
      is_root: raw.is_root,
      ...(rule ? { rule } : {}),
    };
  }

  // ── Edges: shape ─────────────────────────────────────────────────────────
  const edges: [string, string][] = [];
  const seen = new Set<string>();
  for (const raw of rawEdges) {
    if (!Array.isArray(raw) || raw.length !== 2) {
      return fail("invalid_edge", "every edge must be a [from, to] pair");
    }
    const [from, to] = raw;
    if (typeof from !== "string" || typeof to !== "string") {
      return fail("invalid_edge", "edge endpoints must be strings");
    }
    if (!nodes[from] || !nodes[to]) {
      return fail("unknown_endpoint", `edge "${from}" → "${to}" names an unknown node`);
    }
    const key = `${from}->${to}`;
    if (seen.has(key)) return fail("duplicate_edge", `edge "${from}" → "${to}" is repeated`);
    seen.add(key);
    edges.push([from, to]);
  }

  // ── Exactly one root ─────────────────────────────────────────────────────
  const roots = Object.values(nodes).filter((n) => n.is_root);
  if (roots.length !== 1) {
    return fail("root_count", `graph must have exactly one root, found ${roots.length}`);
  }
  const [rootNode] = roots;
  if (!rootNode) return fail("root_count", "graph must have exactly one root");
  const root = rootNode.id;

  // ── Acyclic ──────────────────────────────────────────────────────────────
  // Depth-first over outgoing edges: reaching a node that is still on the
  // stack is a back edge, i.e. a loop. Checked before the parent rules so a
  // loop is reported as a loop instead of as a duplicate parent.
  const state = new Map<string, 1 | 2>(); // 1 = on the stack, 2 = finished
  const visit = (id: string): string | null => {
    const seen = state.get(id);
    if (seen === 1) return id;
    if (seen === 2) return null;
    state.set(id, 1);
    for (const [from, to] of edges) {
      if (from !== id) continue;
      const looped = visit(to);
      if (looped) return looped;
    }
    state.set(id, 2);
    return null;
  };
  for (const id of Object.keys(nodes)) {
    const loopedAt = visit(id);
    if (loopedAt) return fail("cycle", `graph loops back to "${loopedAt}"`);
  }

  // ── Tree shape: one parent per node, root has none ────────────────────────
  const parentOf = new Map<string, string>();
  for (const [from, to] of edges) {
    if (to === root) return fail("incoming_to_root", `root "${root}" cannot have an incoming edge`);
    if (parentOf.has(to)) {
      return fail(
        "multiple_parents",
        `node "${to}" has more than one parent ("${parentOf.get(to)}" and "${from}")`,
      );
    }
    parentOf.set(to, from);
  }

  // ── Reachability ─────────────────────────────────────────────────────────
  const children = new Map<string, string[]>();
  for (const [from, to] of edges) {
    children.set(from, [...(children.get(from) ?? []), to]);
  }
  const reached = new Set<string>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of children.get(current) ?? []) {
      if (!reached.has(child)) {
        reached.add(child);
        queue.push(child);
      }
    }
  }
  const unreachable = Object.keys(nodes).filter((id) => !reached.has(id));
  if (unreachable.length > 0) {
    return fail("unreachable", `not reachable from the root: ${unreachable.join(", ")}`);
  }

  // ── Branch / answer structure ────────────────────────────────────────────
  // A branch asks the router to decide, so it must lead somewhere; an answer
  // node is where a traversal stops, so it must not.
  for (const node of Object.values(nodes)) {
    const outgoing = children.get(node.id)?.length ?? 0;
    if (node.is_branch && outgoing === 0) {
      return fail("branch_structure", `branch "${node.id}" has no outgoing edge`);
    }
    if (!node.is_branch && outgoing > 0) {
      return fail("branch_structure", `answer node "${node.id}" has outgoing edges`);
    }
  }

  return {
    ok: true,
    graph: { nodes, edges, ...(options.options ? { options: options.options } : {}) },
    issues: [],
  };
}

/** Convenience wrapper for callers that only need the verdict. */
export function validatePresetGraph(input: unknown): PresetParseResult {
  return parsePresetGraph(input);
}

/**
 * The canonical preset, built from the tools this process actually registers.
 *
 * `hasCollections`/`webSearch` are both true on purpose: the preset describes
 * what the tree may contain, while per-turn availability (a tenant with no
 * collections, a deployment without SearXNG) is still evaluated when a query
 * runs. Storing the filtered set would bake one deployment's limits into the
 * tenant's default.
 */
export function canonicalPreset(locale: Locale): {
  id: string;
  name: string;
  is_default: boolean;
  schema_version: number;
  graph: PresetGraph;
} {
  const graph = buildAvailableGraph({ hasCollections: true, webSearch: true, erp: true }, locale);
  return {
    id: CANONICAL_PRESET_ID,
    name: getMessage(locale, "presets.canonicalName"),
    is_default: true,
    schema_version: PRESET_SCHEMA_VERSION,
    graph,
  };
}
