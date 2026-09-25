import { canonicalTurnPreset, resolveTurnPreset } from "../../presets/preset-resolver";
import { retrievalQuery } from "../query-context";
import type { PresetGraph } from "../../../domain/graph/preset-validation";
import type { Locale } from "../../../domain/locales/types";
import type { PresetLookup } from "../../presets/preset-resolver";
import type { EdgePayload } from "@enviria/contracts";
import type { ToolName } from "../../../domain/graph/tool-registry";
import { availableToolNames } from "../../../domain/graph/tool-registry";
import { narrowGraphToTools } from "../../../domain/graph/graph-model";
import { isWebSearchConfigured } from "../../../infrastructure/web-search/searxng-service";
import { plog, logWarn } from "../../../shared/pipeline-logger";
import type { ChatTurnService } from "../chat-turn-port";
import { loadTurnViewer } from "../turn-viewer";
import type { FrameSender } from "./frame-sender";

export interface RouteStageInput {
  service: ChatTurnService;
  presetLookup: PresetLookup;
  emit: FrameSender;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  collectionNames: string[];
  /** Interface locale, used for graph labels. */
  locale: Locale;
  messages: { chat: { presetUnavailable: string } };
  treeIndex: number;
  requestedPresetId: string | null;
  erpAvailable?: boolean;
}

export interface RouteStageResult {
  /** The graph the turn walks — the active preset, as the reader sees it. */
  graph: PresetGraph;
  presetId: string;
  edges: EdgePayload[];
  /** Emit one hop and record it for persistence. */
  sendEdge: (from: string, to: string, reasoning: string, resetTree: boolean) => void;
  /** Emit a system trace line for the reasoning panel. */
  sendThinking: (text: string, tool: string) => void;
  /** The query with the previous question folded in, for follow-ups. */
  searchQuery: string;
  conversationHistory: Array<{ role?: string; content?: string }>;
  /** The conversation so far, as the router reads it. */
  historyText: string;
  /**
   * The tools this turn may run: the ones this deployment registers, minus the
   * ones this user switched off.
   *
   * The traversal offers a node's options from this list, so a tool the
   * deployment cannot run is never on offer and never chosen.
   */
  availableTools: ToolName[];
  /** Whether this deployment can search the internet. */
  webSearch: boolean;
}

/**
 * Prepare the turn's routing: the graph it walks, the tools it may use, and
 * the emitters the walk emits through.
 *
 * The stage no longer decides: the traversal asks the router once per hop, so
 * what is decided here is only what the turn *may* do. The graph is emitted
 * once, before any hop, so the flow view can lay out every branch the router
 * could have taken.
 */
export async function routeTurn(input: RouteStageInput): Promise<RouteStageResult> {
  const {
    service: weaviateService,
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    collectionNames: collection_names,
    locale: uiLocale,
    messages: wsMsg,
    treeIndex: treeIdx,
    requestedPresetId,
    presetLookup,
  } = input;

  // ── The conversation so far ───────────────────────────────────────────
  // The router reads the last few turns: a follow-up means nothing without
  // the question it follows.
  let conversationHistoryText = "";
  let conversationHistory: Array<{ role?: string; content?: string }> = [];
  try {
    const turns = await weaviateService.loadTree(user_id, conversation_id);
    conversationHistory = Array.isArray(turns) ? turns : [];
    conversationHistoryText = conversationHistory
      .slice(-4)
      .map((t) => `${t?.role ?? "user"}: ${t?.content ?? ""}`)
      .filter(Boolean)
      .join("\n");
  } catch {
    /* non-fatal */
  }

  // Retrieval text for this turn. Follow-ups ("create a sheet of the
  // differences", "and the others?") carry no subject of their own, so the
  // previous question is folded in — otherwise retrieval returns unrelated
  // rows and the answer claims the knowledge base lacks the topic even
  // though the turn before had it.
  const previousUserQuery =
    [...conversationHistory].reverse().find((t) => (t?.role ?? "") === "user")?.content ?? "";
  const searchQuery = retrievalQuery(query, previousUserQuery, uiLocale);

  // ── Active preset ────────────────────────────────────────────────────
  // `preset_id` on the socket is a request, not a grant: it is authorized
  // against the caller's role and tenant, loaded under that tenant, and
  // re-validated before it is executed. A rejected or stale selection
  // degrades to the canonical preset and says so; it never fails the turn.
  const turnTenantId = await weaviateService.resolveTenantForUser(user_id).catch(() => null);
  let turnPreset;
  try {
    turnPreset = await resolveTurnPreset({
      presets: presetLookup,
      request: {
        requestedPresetId,
        viewer: await loadTurnViewer(user_id, turnTenantId),
        tenantId: turnTenantId,
        locale: uiLocale,
      },
    });
  } catch (presetErr) {
    logWarn("[preset] resolution failed, using canonical:", (presetErr as Error).message);
    turnPreset = canonicalTurnPreset(uiLocale);
  }
  plog(
    "PRESET_RESOLVED",
    {
      requested: requestedPresetId ?? "(none)",
      active: turnPreset.presetId,
      source: turnPreset.source,
      tools: turnPreset.tools.join(", "),
      fallback: turnPreset.fallback ?? "",
    },
    turnPreset.fallback ? "warn" : "info",
  );

  // ── What this turn may run ───────────────────────────────────────────
  // web_search is registered as a tool whenever this deployment has SearXNG
  // credentials — the decision agent then routes to the internet on its own.
  // It is withheld from a tenant with no collections: there is nothing there
  // to be outside of, and the turn would answer about data the tenant does
  // not have.
  const webSearch = isWebSearchConfigured() && collection_names.length > 0;
  const availableTools = availableToolNames({
    hasCollections: collection_names.length > 0,
    webSearch,
    erp: input.erpAvailable,
    userId: user_id,
  });

  // ── Flow-view protocol: the active graph once, before any hop ─────────
  // The graph is the active preset: synthesized from the registry for
  // canonical, or the tenant's stored nodes/edges re-labelled in the
  // reader's locale — then narrowed to the tools this turn may run, so a
  // deployment without ERP never draws a Silkode branch the walk cannot
  // take. It is emitted once, before any traversal, so the flow view can
  // lay out every branch the router could have taken. Decision reasoning
  // rides on the traversal edges below, never on a node description; the
  // reasoning panel reads the `metadata.reasoning` lines.
  const activeGraph = narrowGraphToTools(turnPreset.graph, availableTools);
  const activePresetId = turnPreset.presetId;

  // The hops this turn actually takes, collected for persistence + replay.
  const turnEdges: EdgePayload[] = [];
  const sendEdge = (from: string, to: string, reasoning: string, resetTree: boolean) => {
    const edge: EdgePayload = { from, to, reasoning, tree_index: treeIdx, reset_tree: resetTree };
    turnEdges.push(edge);
    send({ type: "edge", id: query_id, user_id, conversation_id, query_id, payload: edge });
  };
  const sendThinking = (text: string, tool: string) => {
    if (!text) return;
    // payload.type "text", not "response": our renderer only paints
    // "response" payloads, so a thinking line cannot leak into the answer
    // body while the reasoning panel reads this socket.
    //
    // `source: "system"` marks this as the backend's own localized trace
    // text, which the reasoning view sets apart from anything the model
    // writes itself. Entries persisted before the field existed carry no
    // value and are read as system text too.
    send({
      type: "text",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: {
        type: "text",
        metadata: { reasoning: true, source: "system", tool_name: tool, title: null },
        objects: [{ text, ref_ids: [] }],
      },
    });
  };

  // Emit the active graph once, before the first hop, then log it.
  send({ type: "graph", id: query_id, user_id, conversation_id, query_id, payload: activeGraph });
  plog("GRAPH_EMITTED", {
    query_id,
    preset: activePresetId,
    nodes: Object.keys(activeGraph.nodes).length,
    structuralEdges: activeGraph.edges.length,
  });

  if (turnPreset.fallback) {
    // The caller asked for a preset that is not usable: say so in the trace
    // instead of silently drawing a different tree.
    sendThinking(wsMsg.chat.presetUnavailable, "preset");
  }

  return {
    graph: activeGraph,
    presetId: activePresetId,
    edges: turnEdges,
    sendEdge,
    sendThinking,
    searchQuery,
    conversationHistory,
    historyText: conversationHistoryText,
    availableTools,
    webSearch,
  };
}
