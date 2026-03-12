import type { AgentDecision } from "../agent-service";
import { decideIntent } from "../agent-service";
import { canonicalTurnPreset, resolveTurnPreset } from "../preset-resolver";
import { CANONICAL_PRESET_ID } from "../preset-validation";
import { retrievalQuery } from "../query-context";
import { leafNodeId } from "../graph-model";
import type { PresetGraph } from "../preset-validation";
import type { Locale } from "../../locales/types";
import type { PresetLookup, TurnPreset } from "../preset-resolver";
import type { EdgePayload } from "@enviria/contracts";
import type { ModelEndpoint } from "../model-registry";
import { isWebSearchConfigured } from "../searxng-service";
import { reasoningText } from "../graph-model";
import { plog } from "../pipeline-logger";
import type { StackMode } from "../runtime/runtime-state";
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
  /** Interface locale, used for graph labels and system reasoning. */
  locale: Locale;
  messages: { chat: { presetUnavailable: string } };
  treeIndex: number;
  requestedPresetId: string | null;
  baseEndpoint: ModelEndpoint;
  complexEndpoint: ModelEndpoint;
  /**
   * The GPU stack mode. In `big_brain` the flash slot is not running, so intent
   * routing has to use the complex endpoint rather than wait for a dead port.
   */
  stackMode: StackMode;
}

export interface RouteStageResult {
  decision: AgentDecision;
  turnPreset: TurnPreset;
  graph: PresetGraph;
  presetId: string;
  answeredLeafId: string;
  edges: EdgePayload[];
  /** Emit one hop and record it for persistence. */
  sendEdge: (from: string, to: string, reasoning: string, resetTree: boolean) => void;
  /** Emit a system trace line for the reasoning panel. */
  sendThinking: (text: string, tool: string) => void;
  decisionReasoning: string;
  searchQuery: string;
  conversationHistory: Array<{ role?: string; content?: string }>;
}

/**
 * Route a turn and draw its graph.
 *
 * Emits, in order: the graph once, then the root->tool edge. The two emitters it
 * returns are the tool stage's only way to extend the traversal, which keeps the
 * graph-once/edge-per-hop contract in one place.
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
    baseEndpoint: baseEp,
    complexEndpoint: complexEp,
    presetLookup,
    stackMode,
  } = input;

      // ── AgentService: intent routing (Fix 7 — plan_chat.md) ─────────────
      // Mirrors DecisionPrompt in remote/elysia/elysia/tree/prompt_templates.py
      // Fast heuristics first, then a cheap base-model call if needed.
      // Decides: "text_response" | "query" | "aggregate" before any retrieval.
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
      } catch { /* non-fatal */ }

      // Retrieval text for this turn. Follow-ups ("create a sheet of the
      // differences", "and the others?") carry no subject of their own, so the
      // previous question is folded in — otherwise retrieval returns unrelated
      // rows and the answer claims the knowledge base lacks the topic even
      // though the turn before had it.
      const previousUserQuery =
        [...conversationHistory].reverse().find((t) => (t?.role ?? "") === "user")?.content ?? "";
      const searchQuery = retrievalQuery(query, previousUserQuery);

      // In big_brain mode the flash slot (8082) is not running — use the complex endpoint
      // (brain/8081) for intent routing so decideIntent doesn't time out waiting for flash.
      const decisionEp = stackMode === "big_brain" ? complexEp : baseEp;
      // web_search is registered as a tool whenever this deployment has SearXNG
      // credentials — the decision agent then routes to the internet on its own.
      const webSearchAvailable = isWebSearchConfigured();

      // ── Active preset ────────────────────────────────────────────────────
      // `preset_id` on the socket is a request, not a grant: it is authorized
      // against the caller's role and tenant, loaded under that tenant, and
      // re-validated before it is executed. A rejected or stale selection
      // degrades to the canonical preset and says so; it never fails the turn.
      const turnTenantId = await weaviateService.resolveTenantForUser(user_id).catch(() => null);
      let turnPreset: TurnPreset;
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
        console.warn("[preset] resolution failed, using canonical:", (presetErr as Error).message);
        turnPreset = canonicalTurnPreset(uiLocale);
      }
      plog("PRESET_RESOLVED", {
        requested: requestedPresetId ?? "(none)",
        active: turnPreset.presetId,
        source: turnPreset.source,
        tools: turnPreset.tools.join(", "),
        fallback: turnPreset.fallback ?? "",
      }, turnPreset.fallback ? "warn" : "info");

      // The router is offered only the tools the active preset exposes. A tool
      // the tenant left out is not merely hidden from the picture — it can never
      // be chosen, including through a fast-path heuristic.
      const decision = await decideIntent(
        query,
        collection_names.length > 0,
        conversationHistoryText,
        decisionEp,
        { webSearch: webSearchAvailable, userId: user_id, presetTools: turnPreset.tools }
      );

      // System-authored routing reasons resolve through the locale; when the
      // routing model answered with its own prose, that text is used verbatim.
      const decisionReasoning = decision.reasoningKey
        ? reasoningText(decision.reasoningKey, uiLocale)
        : decision.reasoning;

      plog("INTENT_DECIDED", {
        tool: decision.tool,
        displayHint: decision.displayHint,
        fallback: decision.fallback,
        reasoning: decisionReasoning.slice(0, 120),
        decisionModel: decisionEp.model,
        collections: collection_names.length,
      });

      // ── Flow-view protocol: the active graph once, then an edge per hop ─────
      // The graph is the active preset: synthesized from the registry for
      // canonical, or the tenant's stored nodes/edges re-labelled in the
      // reader's locale. It is emitted once, before any traversal, so the flow
      // view can lay out every branch the router could have taken. Decision
      // reasoning rides on the traversal edges below, never on a node
      // description; the reasoning panel reads the `metadata.reasoning` lines.
      //
      // An authored preset can put a leaf where the pipeline expects a branch,
      // and then the traversal would emit an edge to a node the picture does not
      // contain. That is a broken preset rather than a broken turn, so the graph
      // falls back to canonical and the reason is recorded.
      const answeredLeafId = leafNodeId(decision.tool);
      const traversable =
        !!turnPreset.graph.nodes[decision.tool] &&
        (decision.tool === "text_response" || !!turnPreset.graph.nodes[answeredLeafId]);
      const activeGraph = traversable ? turnPreset.graph : canonicalTurnPreset(uiLocale).graph;
      const activePresetId = traversable ? turnPreset.presetId : CANONICAL_PRESET_ID;
      if (!traversable) {
        plog(
          "PRESET_GRAPH_MISMATCH",
          { preset: turnPreset.presetId, tool: decision.tool, leaf: answeredLeafId },
          "warn"
        );
      }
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
        send({ type: "text", id: query_id, user_id, conversation_id, query_id,
          payload: { type: "text", metadata: { reasoning: true, source: "system", tool_name: tool, title: null },
            objects: [{ text, ref_ids: [] }] } });
      };

      // Emit the active graph once, before the first edge, then log it.
      send({ type: "graph", id: query_id, user_id, conversation_id, query_id, payload: activeGraph });
      plog("GRAPH_EMITTED", {
        query_id,
        tool: decision.tool,
        preset: activePresetId,
        nodes: Object.keys(activeGraph.nodes).length,
        structuralEdges: activeGraph.edges.length,
      });

      // Hop 1 — root → the chosen tool. Only the first edge of a turn carries
      // reset semantics: the flow view starts a fresh traversal here. The leaf
      // this turn answers on was resolved together with the graph above.
      if (turnPreset.fallback) {
        // The caller asked for a preset that is not usable: say so in the trace
        // instead of silently drawing a different tree.
        sendThinking(wsMsg.chat.presetUnavailable, "preset");
      }
      sendThinking(decisionReasoning, "decision");
      sendEdge("root", decision.tool, decisionReasoning, true);


  return {
    decision,
    turnPreset,
    graph: activeGraph,
    presetId: activePresetId,
    answeredLeafId,
    edges: turnEdges,
    sendEdge,
    sendThinking,
    decisionReasoning,
    searchQuery,
    conversationHistory,
  };
}
