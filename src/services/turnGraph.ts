/**
 * The 0.3 frontend's flow-view contract.
 *
 * That frontend dropped `tree_update` and renders the conversation graph from
 * two message types instead: `graph` (the whole node set plus edges) and `edge`
 * (one hop, carrying the reasoning shown in the node's details panel and
 * replayed as a thinking entry when a transcript is reloaded). Shapes mirror
 * `GraphPayload` / `EdgePayload` / `TreeNode` in the upstream frontend's
 * `app/types/chat.ts` and `app/types/objects.ts`.
 *
 * The Bun backend emits these *alongside* `tree_update`, which stays the source
 * our own flow view reads. Emitting both is what lets the two frontends coexist
 * during the migration; dropping either breaks one of them.
 */

export type GraphNode = {
  id: string;
  name: string;
  description: string | null;
  instruction: string | null;
  is_branch: boolean;
  is_root: boolean;
};

export type GraphPayload = {
  nodes: { [key: string]: GraphNode };
  edges: [string, string][];
};

export type EdgePayload = {
  from: string;
  to: string;
  reasoning: string;
  tree_index: number;
  reset_tree: boolean;
};

/**
 * Flow-view labels, one map for every node the backend can produce.
 *
 * These are the only strings the graph carries that a user reads, so a
 * localization pass later has exactly one place to touch. Ids stay machine
 * shaped (`aggregate_text_response`) because the frontend keys nodes by them;
 * only `name` is display text.
 */
export const TOOL_LABELS: Record<string, string> = {
  root: "Root",
  text_response: "Text response",
  aggregate: "Aggregate",
  visualize: "Visualize",
  retrieve_structured: "Retrieve",
  web_search: "Web search",
  query: "Query",
};

export const toolLabel = (tool: string): string => TOOL_LABELS[tool] ?? tool;

/**
 * The node id a tool's answer hangs off.
 *
 * `text_response` answers on its own node — the tool *is* the leaf — while every
 * retrieval tool splits into `<tool>` and `<tool>_text_response`. The tree
 * updates use the same convention, so the flow view lines up whichever source
 * it is reading.
 */
export const leafNodeId = (tool: string): string =>
  tool === "text_response" ? "text_response" : `${tool}_text_response`;
