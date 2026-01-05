/**
 * The flow-view wire contract — the sole runtime graph protocol.
 *
 * The conversation graph travels as two message types: `graph` (the whole
 * available node set plus its structural edges, emitted once before traversal)
 * and `edge` (one hop, carrying the reasoning shown in the node's details panel
 * and replayed as a thinking entry when a transcript is reloaded). Shapes mirror
 * `GraphPayload` / `EdgePayload` / `GraphNode` in the frontend's
 * `app/types/chat.ts` and `app/types/objects.ts`.
 *
 * `tree_update` and the nested base-tree projection are gone: this file now
 * holds only the wire types, while `graphModel.ts` builds the graph the handler
 * emits and owns the leaf-id convention the traversal edges share.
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
