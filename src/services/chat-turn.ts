import { peekTreeConfig } from "../routes/tree-config";
import {
  buildSystemMessage,
  type AgentPersona,
  type EnvRecord,
} from "./brain/brain-service";
import { sanitizeTitle } from "./conversation-title";
import {
  resolveModelEndpoint,
  type ModelEndpoint,
  type ProcessingMode,
} from "./model-registry";
import type { StackMode } from "./runtime/runtime-state";
import { plog, plogSection } from "./pipeline-logger";
import { detectLocale } from "../locales";
import { recordRawAudit } from "./raw-audit";
import { accounts } from "../repositories/account-repository";
import { createQuotaStore } from "../repositories/quota-repository";
import { persistTurn } from "./pipeline/persist-stage";
import { generateTitle } from "./pipeline/title-stage";
import type { ChatTurnService } from "./chat-turn-port";
import type { PresetLookup } from "./preset-resolver";
import type { QuotaStore } from "../repositories/quota-repository";
import { resolveTurn } from "./pipeline/resolve-stage";
import { routeTurn } from "./pipeline/route-stage";
import { runToolStage } from "./pipeline/tool-stage";
import type { QueryEmbedder } from "./pipeline/tool-stage";
import { streamAnswer } from "./pipeline/answer-stage";

/**
 * One chat turn, end to end: intent routing → the flow-view graph/edge protocol
 * → tool execution → streamed answer → title → persistence.
 *
 * This is the domain logic that used to live inline in the `/ws/query` socket
 * handler in `index.ts`. The socket wiring (open/heartbeat/close, JSON framing)
 * stays there; `index.ts` parses the inbound message and delegates here, so the
 * turn can be reasoned about and tested as a service rather than as a closure
 * buried in the route table.
 */

// ── Smart conversation recall helper ────────────────────────────────────────
// Only injects history when the user's query references prior context
// (pronouns, "again", "continue", "that", etc.). Fresh questions get 0 history tokens.
// ─── Chart-building helper ────────────────────────────────────────────────
// Used by the visualize branch in /ws/query.
// Tries to build a BarPayload from arbitrary Weaviate records.
// Strategy 1: if there's a label field + numeric field → plot label→value.
// Strategy 2: count occurrences of a categorical field.
// Returns null when records have no usable fields.

// ─── DocumentPayload mapper ───────────────────────────────────────────────
// Transforms a raw Weaviate record into the DocumentPayload shape that
// DocumentDisplay expects. Works for any collection schema — uses best-effort
// field extraction for title, author, date, content.


/** Everything the turn needs from the socket layer and the process singletons. */
/** A lookup that always answers "no authored preset" — the canonical one runs. */
const NO_AUTHORED_PRESETS: PresetLookup = {
  getPreset: async () => null,
};

export interface ChatTurnDeps {
  /** The live socket, used only to read the client IP for guest quotas. */
  ws: unknown;
  /** JSON-serialising send that swallows writes to a disconnected client. */
  send: (msg: object) => void;
  /** The parsed inbound message (unknown shape). */
  data: Record<string, unknown>;
  weaviateService: ChatTurnService;
  /** Counter store for guests; the repository-backed one by default. */
  quotaStore?: QuotaStore;
  /** Account lookup used by the quota gate; the repository by default. */
  accountStatus?: typeof accounts.findStatusById;
  /**
   * Preset lookup. Presets live in Weaviate behind the raw client, so the
   * caller supplies it. Omitting it means "no authored preset": the canonical
   * graph runs, which is also what happens for a tenant with no presets.
   */
  presetLookup?: PresetLookup;
  /** Stream idle timeout, lowered by tests to reach the cut-short path. */
  streamIdleTimeoutMs?: number;
  /**
   * Query embedder for hybrid retrieval. Omitted in production, where the local
   * sentence-transformer is used; tests inject a stub so an offline turn never
   * loads (or downloads) a model.
   */
  embedQuery?: QueryEmbedder;
  /**
   * The process's active processing mode, supplied by the caller that owns the
   * runtime state. A per-message `processing_mode` on the socket wins.
   */
  processingMode?: ProcessingMode;
  /**
   * The active GPU stack mode. Routes intent decisions to the brain endpoint in
   * `big_brain`, where the flash slot is not running.
   */
  stackMode?: StackMode;
}

export async function runChatTurn({
  ws,
  send,
  data,
  weaviateService,
  quotaStore = createQuotaStore(),
  accountStatus = accounts.findStatusById,
  presetLookup = NO_AUTHORED_PRESETS,
  streamIdleTimeoutMs,
  embedQuery,
  processingMode = "cloud",
  stackMode = "conversation",
}: ChatTurnDeps): Promise<void> {
      // Legacy brain_context path — pre-existing pipeline that pre-fetches
      // Weaviate results client-side and sends them here for system-message building.
      if (Array.isArray(data?.weaviate_results)) {
        const results = data.weaviate_results as EnvRecord[];
        send({ type: "brain_context", status: "success", system_message: buildSystemMessage(results), record_count: results.length });
        return;
      }

      // Standard query path — frontend sends { user_id, query, query_id, conversation_id, ... }
      // Note: no `type` field is set by the frontend — the old `type !== "query"` guard was wrong.
      if (!data?.query) {
        // Not a query message and not a weaviate_results message — ignore
        return;
      }

      const { user_id, conversation_id, query_id, query, collection_names: request_collection_names = [], tree_index: treeIdx = 0, processing_mode: msgMode, locale = "" } = data as {
        user_id: string;
        conversation_id: string;
        query_id: string;
        query: string;
        collection_names: string[];
        route?: string;
        mimick?: boolean;
        tree_index?: number;
        processing_mode?: string;
        locale?: string;
      };

      const resolvedTurn = await resolveTurn({
        service: weaviateService,
        ws,
        emit: send,
        userId: user_id,
        conversationId: conversation_id,
        queryId: query_id,
        query,
        locale,
        requestedCollections: request_collection_names,
        quotaStore,
        accountStatus,
      });
      if (!resolvedTurn.admitted) return;

      const collection_names: string[] = resolvedTurn.collectionNames;
      const queryStartedAt = resolvedTurn.startedAt;
      const wsMsg = resolvedTurn.messages;
      const uiLocale = detectLocale(locale);
      // Honour the per-message processing_mode if provided by the frontend.
      // Falls back to the module-level mode when absent.
      const effectiveMode: "cloud" | "local" =
        msgMode === "local" || msgMode === "cloud" ? msgMode : processingMode;

      // ── Resolve LLM endpoints — one per model, provider-aware ───────────
      // resolveModelEndpoint() handles every combination automatically:
      //   - mode=cloud, base=openai, complex=gemini → different URL+key per call
      //   - mode=local, custom API base + optional key → fully respected
      //   - azure per-deployment URL → reads MODEL_API_BASE
      //   - ollama / no-key providers → no key, local URL
      let rawSettings: Record<string, unknown> | undefined;
      // Agent persona (style / description / end goal) — the TS counterpart of
      // the Python tree's Atlas. The Settings config seeds it; the per-chat
      // panel (POST /tree/config) overrides it. /ws/query injects both into
      // the answering prompt via buildSystemMessage.
      let agentPersona: AgentPersona = {};
      try {
        // Guests carry only a device fingerprint — getUserTenants comes back
        // empty, so fall back to the showcase tenant (resolveTenantForUser), the
        // same tenant /init/tree and /guest/collections use. Without this a
        // guest in local mode hits the dead temp_router default → ECONNREFUSED.
        const tenantId = await weaviateService.resolveTenantForUser(user_id);
        if (tenantId) {
          const configs = await weaviateService.getTenantConfigs(tenantId);
          const defaultCfg = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
          if (defaultCfg?.uuid) {
            const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
            rawSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
            agentPersona = {
              style: loaded?.backend?.style ?? "",
              description: loaded?.backend?.agent_description ?? "",
              endGoal: loaded?.backend?.end_goal ?? "",
            };
          }
        }
      } catch {
        // Config unavailable — resolveModelEndpoint falls back to env / LOCAL_CONFIG
      }

      // Per-conversation override from the chat configuration panel — same
      // process, so the tree-config module cache is authoritative.
      const chatConfig = peekTreeConfig(user_id, conversation_id);
      if (chatConfig) {
        agentPersona = {
          style: chatConfig.style ?? agentPersona.style,
          description: chatConfig.agent_description ?? agentPersona.description,
          endGoal: chatConfig.end_goal ?? agentPersona.endGoal,
        };
      }

      // base  = fast/cheap model (decisions, NER, titles, suggestions)
      // complex = high-quality model (query answering, analysis)
      // Inject the per-message effectiveMode so resolveModelEndpoint picks the right
      // provider/URL even if the user's stored settings have a different PROCESSING_MODE.
      const settingsWithMode: Record<string, unknown> = {
        ...(rawSettings ?? {}),
        PROCESSING_MODE: effectiveMode,
      };
      const baseEp:    ModelEndpoint = resolveModelEndpoint("base",    settingsWithMode);
      const complexEp: ModelEndpoint = resolveModelEndpoint("complex", settingsWithMode);

      plog("QUERY_ENDPOINTS", {
        mode: effectiveMode,
        baseModel: baseEp.model,
        baseProvider: baseEp.provider,
        baseUrl: baseEp.url,
        complexModel: complexEp.model,
        complexProvider: complexEp.provider,
        complexUrl: complexEp.url,
      });

      const routed = await routeTurn({
        service: weaviateService,
        presetLookup,
        emit: send,
        userId: user_id,
        conversationId: conversation_id,
        queryId: query_id,
        query,
        collectionNames: collection_names,
        locale: uiLocale,
        messages: wsMsg,
        treeIndex: treeIdx,
        requestedPresetId: typeof data.preset_id === "string" ? data.preset_id : null,
        baseEndpoint: baseEp,
        complexEndpoint: complexEp,
        stackMode,
      });
      const {
        decision,
        graph: activeGraph,
        presetId: activePresetId,
        answeredLeafId,
        edges: turnEdges,
        sendEdge,
        sendThinking,
        decisionReasoning,
        searchQuery,
        conversationHistory,
      } = routed;

      const tool = await runToolStage({
        service: weaviateService,
        decision,
        emit: send,
        sendEdge,
        sendThinking,
        userId: user_id,
        conversationId: conversation_id,
        queryId: query_id,
        query,
        searchQuery,
        collectionNames: collection_names,
        locale: uiLocale,
        messages: wsMsg,
        agentPersona,
        answeredLeafId,
        decisionReasoning,
        complexEndpoint: complexEp,
        rawSettings,
        embedQuery,
      });
      if (!tool.completed) return;
      const { envRecords, systemMessage, toolMessage } = tool;


      const answer = await streamAnswer({
        emit: send,
        userId: user_id,
        conversationId: conversation_id,
        queryId: query_id,
        query,
        systemMessage,
        conversationHistory,
        decision,
        complexEndpoint: complexEp,
        messages: wsMsg,
        envRecords,
        streamIdleTimeoutMs,
      });
      if (!answer.completed) return;
      const answeredAt = Date.now();
      const fullResponse = answer.fullResponse;


      // ── Raw audit (ephemeral, opt-in) ─────────────────────────────────────
      // The semantic trace already went out as localized lines anyone can read.
      // The raw prompt, the provider/model and the raw answer are a different
      // class of data: they are buffered only when this tenant has opted in
      // (`RAW_AUDIT_ENABLED`, off by default), only in memory, and only for the
      // TTL the audit route advertises. None of it is written with the turn.
      if (rawSettings?.RAW_AUDIT_ENABLED === true) {
        try {
          const auditTenantId =
            await weaviateService.resolveTenantForUser(user_id);
          if (auditTenantId) {
            recordRawAudit({
              tenantId: auditTenantId,
              userId: user_id,
              conversationId: conversation_id,
              queryId: query_id,
              tool: decision.tool,
              provider: complexEp.provider,
              model: complexEp.model,
              prompt: systemMessage,
              response: fullResponse,
              contextRecords: envRecords.length,
              contextChars: envRecords.reduce(
                (sum, r) => sum + String(r.content ?? "").length,
                0
              ),
            });
            // Counts only — never the prompt or the answer.
            plog("RAW_AUDIT_BUFFERED", {
              query_id,
              tool: decision.tool,
              promptChars: systemMessage.length,
              responseChars: fullResponse.length,
            });
          }
        } catch {
          // Auditing is best-effort: it must never break the answer.
        }
      }
      // The traversal is already complete: the graph was emitted once up front
      // and every hop went out as an `edge` before the answer streamed, so there
      // is no retrospective final graph or tree_update to send here.

      const { title: conversationTitle, previousTurns } = await generateTitle({
        service: weaviateService,
        userId: user_id,
        conversationId: conversation_id,
        queryId: query_id,
        query,
        answer: fullResponse,
        baseEndpoint: baseEp,
        complexEndpoint: complexEp,
        send,
      });



      await persistTurn({
        service: weaviateService,
        userId: user_id,
        conversationId: conversation_id,
        queryId: query_id,
        query,
        answer: fullResponse,
        previousTurns,
        startedAt: queryStartedAt,
        answeredAt,
        tool: decision.tool,
        leafId: answeredLeafId,
        toolMessage,
        reasoning: decisionReasoning,
        graph: activeGraph,
        edges: turnEdges,
        presetId: activePresetId,
        baseModel: baseEp.model,
        complexModel: complexEp.model,
        collections: collection_names,
        title: conversationTitle || sanitizeTitle("", query),
      });
      send({ type: "completed", id: query_id, user_id, conversation_id, query_id, payload: { error: "" } });
      plogSection("CHAT QUERY COMPLETE");
      plog("QUERY_DONE", {
        query_id,
        tool: decision.tool,
        contextRecords: envRecords.length,
        collections: collection_names.join(", ") || "(none)",
        responseLen: fullResponse.length,
      });
}
