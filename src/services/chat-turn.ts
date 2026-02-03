import prisma from "./prisma";
import { processingMode, stackMode } from "../routes/api";
import { peekTreeConfig } from "../routes/tree-config";
import type { WeaviateService } from "../weaviate/service";
import {
  buildSystemMessage,
  type AgentPersona,
  type EnvRecord,
} from "./brain/brain-service";
import { decideIntent } from "./agent-service";
import {
  searchWeb,
  buildWebSearchContext,
  toWebSourceCard,
  isWebSearchConfigured,
  type WebSearchResult,
} from "./searxng-service";
import { sanitizeTitle } from "./conversation-title";
import type { EdgePayload } from "./turn-graph";
import { reasoningText, leafNodeId } from "./graph-model";
import {
  canonicalTurnPreset,
  presetLookupFor,
  resolveTurnPreset,
  type TurnPreset,
} from "./preset-resolver";
import type { PresetViewer } from "./preset-auth";
import { CANONICAL_PRESET_ID } from "./preset-validation";
import { retrievalQuery } from "./query-context";
import { EmbeddingService } from "./embedding-service";
import {
  resolveEmbedModel,
  resolveModelEndpoint,
  getMaxOutputTokens,
  type ModelEndpoint,
} from "./model-registry";
import { plog, plogSection, logInfo } from "./pipeline-logger";
import { detectLocale, getMessages } from "../locales";
import { consumeGuestMessage, clientIp } from "./guest-quota";
import { recordRawAudit } from "./raw-audit";
import { buildViewEnvironment } from "./view-environment";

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
const REFERENTIAL_PATTERNS =
  /\b(that|this|those|these|it|they|them|again|continue|more|previous|earlier|above|before|last|you said|you mentioned|follow.?up|the others?|the differences?|differences? between|compared?)\b/i;

function buildConversationMessages(
  query: string,
  history: Array<{ role?: string; content?: string; type?: string; text?: string }>
): Array<{ role: string; content: string }> {
  if (!history || history.length === 0) return [];
  if (!REFERENTIAL_PATTERNS.test(query)) return [];

  // Include last 4 turns max (2 user + 2 assistant) to stay token-efficient
  const recent = history.slice(-4);
  return recent
    .map((t) => ({
      role: (t.role === "assistant" || t.type === "system") ? "assistant" : "user",
      content: (t.content || t.text || "").slice(0, 500),
    }))
    .filter((m) => m.content.length > 0);
}

// ─── Chart-building helper ────────────────────────────────────────────────
// Used by the visualize branch in /ws/query.
// Tries to build a BarPayload from arbitrary Weaviate records.
// Strategy 1: if there's a label field + numeric field → plot label→value.
// Strategy 2: count occurrences of a categorical field.
// Returns null when records have no usable fields.
function tryBuildBarChart(
  items: unknown[],
  collectionName: string,
  query: string
): { title: string; description: string; x_axis_label: string; y_axis_label: string; data: { x_labels: (string | number)[]; y_values: { [k: string]: number[] } } } | null {
  if (!items || items.length === 0) return null;

  const SKIP = new Set(["uuid", "_REF_ID", "ELYSIA_SUMMARY", "chunk_spans", "raw_details"]);
  const sample = items[0] as Record<string, unknown>;
  const keys = Object.keys(sample).filter((k) => !SKIP.has(k) && !k.startsWith("_"));

  // Find numeric fields (values that parse as finite numbers)
  const numericKeys = keys.filter((k) => {
    const v = sample[k];
    return typeof v === "number" && isFinite(v as number);
  });

  // Find short string label fields (categorical, not long-form text)
  const labelKeys = keys.filter((k) => {
    const v = sample[k];
    return typeof v === "string" && (v as string).length <= 60 && (v as string).length > 0;
  });

  // Strategy 1: label + numeric → scatter/bar of value per label
  if (labelKeys.length > 0 && numericKeys.length > 0) {
    const labelKey = labelKeys[0];
    const valueKey = numericKeys[0];
    const slice = (items as Record<string, unknown>[]).slice(0, 20);
    const x_labels = slice.map((i) => String(i[labelKey] ?? ""));
    const y_values: { [k: string]: number[] } = {};
    y_values[valueKey] = slice.map((i) => Number(i[valueKey] ?? 0));
    return {
      title: query.slice(0, 60),
      description: `${valueKey} by ${labelKey} from ${collectionName}`,
      x_axis_label: labelKey,
      y_axis_label: valueKey,
      data: { x_labels, y_values },
    };
  }

  // Strategy 2: count by a categorical label field
  if (labelKeys.length > 0) {
    const labelKey = labelKeys[0];
    const counts: Record<string, number> = {};
    for (const item of items as Record<string, unknown>[]) {
      const val = String(item[labelKey] ?? "unknown");
      counts[val] = (counts[val] ?? 0) + 1;
    }
    const sorted = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15);
    const x_labels = sorted.map(([k]) => k);
    const y_values: { [k: string]: number[] } = { count: sorted.map(([, v]) => v) };
    return {
      title: query.slice(0, 60),
      description: `Count by ${labelKey} from ${collectionName}`,
      x_axis_label: labelKey,
      y_axis_label: "count",
      data: { x_labels, y_values },
    };
  }

  return null;
}

// ─── DocumentPayload mapper ───────────────────────────────────────────────
// Transforms a raw Weaviate record into the DocumentPayload shape that
// DocumentDisplay expects. Works for any collection schema — uses best-effort
// field extraction for title, author, date, content.
function toDocumentPayload(
  item: Record<string, unknown>,
  collectionName: string
): Record<string, unknown> {
  const str = (v: unknown): string =>
    typeof v === "string" ? v : typeof v === "number" ? String(v) : "";

  // Title: try common field names in priority order
  const title =
    str(item.doc_title ?? item.title ?? item.name ?? item.subject ??
        item.product_name ?? item.service_name ?? item.service ?? item.heading) ||
    str(item.content).slice(0, 80) ||
    str(item.ELYSIA_SUMMARY).slice(0, 80) ||
    "Document";

  // Author: try common author fields
  const author = str(
    item.doc_author ?? item.author ?? item.ticket_author ??
    item.message_author ?? item.created_by ?? item.owner
  );

  // Date: try common date fields
  const date = str(
    item.doc_date ?? item.primary_date ?? item.created_at ??
    item.ticket_updated_at ?? item.date
  );

  // Content preview: main text field
  const content = str(
    item.content ?? item.ELYSIA_SUMMARY ?? item.description ??
    item.product_description ?? item.summary ?? item.body
  );

  return {
    title,
    author,
    date,
    content,
    category: str(item.category),
    collection_name: collectionName,
    chunk_spans: [],
    _REF_ID: str(item._uuid ?? item._REF_ID),
  };
}

/**
 * The caller, as the preset rules need to see them.
 *
 * `user_id` on the socket is a UUID for a signed-in account and a device
 * fingerprint for a guest, so a lookup miss means "guest" — never an error and
 * never a grant. The tenant comes from the membership resolved for this turn,
 * falling back to the PostgreSQL column, which is the same precedence
 * `routes/presets.ts` uses; reading it from the request instead would let a
 * caller pick which tenant's presets they may select.
 */
async function loadTurnViewer(userId: string, tenantId: string | null): Promise<PresetViewer | null> {
  try {
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, status: true, tenantId: true },
    });
    if (!row) return null;
    return {
      userId: row.id,
      role: row.role,
      status: row.status,
      tenantId: tenantId ?? row.tenantId,
    };
  } catch {
    // An identity we cannot verify is a guest for authorization purposes.
    return null;
  }
}

/** Everything the turn needs from the socket layer and the process singletons. */
export interface ChatTurnDeps {
  /** The live socket, used only to read the client IP for guest quotas. */
  ws: unknown;
  /** JSON-serialising send that swallows writes to a disconnected client. */
  send: (msg: object) => void;
  /** The parsed inbound message (unknown shape). */
  data: Record<string, unknown>;
  weaviateService: WeaviateService;
}

export async function runChatTurn({
  ws,
  send,
  data,
  weaviateService,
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

      // ── Collection resolution ────────────────────────────────────────────
      // An empty list is not "search nothing". The chat selector sends [] when it
      // has nothing selected yet (fresh tab), and it can keep names that were
      // renamed or dropped after its cached list was built. Retrieval then ran
      // over zero collections and the model answered "the knowledge base does not
      // contain documents about that" for data that is plainly there. Resolve to
      // what the caller can actually see: drop unknown names, and fall back to the
      // visible set when nothing valid is left.
      let collection_names: string[] = Array.isArray(request_collection_names)
        ? request_collection_names.filter((n) => typeof n === "string" && n.trim()).map((n) => n.trim())
        : [];
      try {
        const scopeTenant = await weaviateService.resolveTenantForUser(user_id);
        if (scopeTenant) {
          const visible: string[] = (await weaviateService.getTenantCollections(scopeTenant))
            .map((c: { weaviate_collection_name?: string; name?: string }) => c.weaviate_collection_name || c.name || "")
            .filter(Boolean);
          const visibleSet = new Set(visible);
          const kept = collection_names.filter((n) => visibleSet.has(n));
          const dropped = collection_names.filter((n) => !visibleSet.has(n));
          if (dropped.length > 0) {
            console.warn(`[query] dropping ${dropped.length} collection(s) not visible to ${user_id}: ${dropped.join(", ")}`);
          }
          if (kept.length === 0 && visible.length > 0) {
            logInfo(`[query] no usable collection selected — defaulting to all ${visible.length} visible: ${visible.join(", ")}`);
            collection_names = visible;
          } else {
            collection_names = kept;
          }
        }
      } catch (scopeErr) {
        // Never break chat over this — keep whatever the client sent.
        console.warn("[query] collection scope resolution failed:", (scopeErr as Error).message);
      }

      // Wall-clock start of the turn. Persisted with the answer so the
      // evaluation view can report how long the query took.
      const queryStartedAt = Date.now();

      // UI locale sent by the frontend (SocketContext.sendQuery) — every
      // user-facing status/error in this pipeline resolves through it,
      // mirroring the /ws/process_collection precedent. The same value is handed
      // to the system prompt so the answer language follows the interface rather
      // than whatever language the question happened to be typed in.
      const uiLocale = detectLocale(locale);
      const wsMsg = getMessages(uiLocale);

      // Honour the per-message processing_mode if provided by the frontend.
      // Falls back to the module-level processingMode (set by the mode toggle) when absent.
      const effectiveMode: "cloud" | "local" =
        (msgMode === "local" || msgMode === "cloud") ? msgMode : processingMode;

      plogSection("CHAT QUERY");
      plog("QUERY_RECEIVED", {
        user_id,
        query_id,
        conversation_id,
        mode: effectiveMode,
        collections: collection_names.join(", ") || "(none)",
        webSearchAvailable: isWebSearchConfigured(),
        queryLen: query.length,
        queryPreview: query.slice(0, 80),
      });

      if (!user_id || !query) {
        send({ type: "error", id: "", user_id: user_id || "", conversation_id: conversation_id || "", query_id: query_id || "", payload: { text: wsMsg.chat.userIdQueryRequired } });
        return;
      }

      // ── Guest quota ─────────────────────────────────────────────────────
      // `user_id` is a device fingerprint for unauthenticated visitors and a
      // real UUID for signed-in ones. Only the latter exists in Postgres, so a
      // lookup miss means "guest" — capped per device AND per client IP. A row
      // that exists but is no longer APPROVED (revoked after login, still
      // holding an unexpired JWT) is capped the same way.
      try {
        const knownUser = await prisma.user.findUnique({
          where: { id: user_id },
          select: { id: true, status: true },
        });
        const approved =
          !!knownUser &&
          String(knownUser.status || "APPROVED").toUpperCase() === "APPROVED";
        if (!approved) {
          const ip = clientIp((ws as { data?: { request?: { headers?: unknown } } })?.data?.request?.headers);
          const quota = await consumeGuestMessage({ prisma, fingerprint: user_id, ip });
          if (!quota.allowed) {
            plog("GUEST_LIMIT", { used: quota.used, limit: quota.limit, scope: quota.scope }, "warn");
            send({
              type: "error", id: query_id, user_id, conversation_id, query_id,
              payload: {
                text: wsMsg.chat.guestLimitReached
                  .replace("{limit}", String(quota.limit))
                  .replace("{resets}", quota.resetsAt.slice(11, 16)),
                error: "guest_limit_reached",
              },
            });
            return;
          }
        }
      } catch (quotaErr) {
        // Never break chat because the counter failed.
        console.warn("[guest-quota] check failed, allowing request:", (quotaErr as Error).message);
      }

      send({ type: "status", id: query_id, user_id, conversation_id, query_id, payload: { text: wsMsg.chat.statusThinking, error: "" } });

      // ── NER pre-response (immediate, no LLM needed) ──────────────────────
      // Simple regex NER — same logic as POST /util/ner
      const NER_STOP = new Set(["a","an","the","and","or","but","in","on","at","to","for","of","with","by","from","is","are","was","were"]);
      const nerEntityRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+|[A-Z]{2,})\b/g;
      const nerNounRe = /\b([a-zA-Z]{3,})\b/g;
      const entity_spans: [number, number][] = [];
      const noun_spans: [number, number][] = [];
      let m: RegExpExecArray | null;
      while ((m = nerEntityRe.exec(query)) !== null) entity_spans.push([m.index, m.index + m[0].length]);
      while ((m = nerNounRe.exec(query)) !== null) {
        if (!NER_STOP.has(m[1].toLowerCase())) noun_spans.push([m.index, m.index + m[1].length]);
      }
      send({ type: "ner", id: query_id, user_id, conversation_id, query_id, payload: { text: query, entity_spans, noun_spans, error: "" } });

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
      const requestedPresetId = typeof data.preset_id === "string" ? data.preset_id : null;
      const turnTenantId = await weaviateService.resolveTenantForUser(user_id).catch(() => null);
      let turnPreset: TurnPreset;
      try {
        turnPreset = await resolveTurnPreset({
          presets: presetLookupFor(weaviateService),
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

      // ── Step 1: Tool execution — status → fetch/aggregate/visualize ──────
      // Mirrors: Tool.status sent before each tool runs; the tool → answer hop
      // is emitted once the outcome text is known, before the answer streams.
      const envRecords: EnvRecord[] = [];
      // Web search results, when the decision agent routed this turn to the internet.
      let webResults: WebSearchResult[] = [];
      let webSearchError = "";
      // Outcome text shown on the tool node (also persisted, so the flow view of
      // a reloaded conversation explains the branch the same way it did live).
      let toolMessage = "";

      if (decision.tool === "text_response") {
        // Conversational / identity path — no Weaviate, direct to LLM
        // Mirrors: FakeTextResponse tool (status: "Writing response…")
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "aggregate") {
        // Aggregation path — mirrors Aggregate tool (status: "Aggregating…")
        // Fetches larger page and lets the LLM summarize statistics.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusAggregating, error: "" } });

        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "aggregate", collection: colName, pageSize: 50 });
            const retrieveTs = Date.now();
            const { items } = await weaviateService.getPaginatedCollectionData({
              collection_name: colName, page_size: 50, query: searchQuery,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "aggregate", collection: colName, records: items.length, durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            if (items.length > 0) {
              send({ type: "result", id: `agg-${query_id}-${colName}`, user_id, conversation_id, query_id,
                payload: { type: "table", objects: items.slice(0, 50),
                  metadata: { collection_name: colName, query_text: query,
                    return_type: "aggregation", output_type: "original" } } });
            }
          } catch (e) {
            plog("RAG_RETRIEVE_ERROR", { tool: "aggregate", collection: colName, error: (e as Error).message }, "error");
          }
        }

        toolMessage = wsMsg.chat.reasoningAggregated.replace("{records}", String(envRecords.length));
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "visualize") {
        // Visualize path — mirrors Visualise tool (status: "Visualizing…")
        // Fetches records, tries to build a bar chart; falls back to table.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusVisualizing, error: "" } });

        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "visualize", collection: colName, pageSize: 40 });
            const retrieveTs = Date.now();
            const { items } = await weaviateService.getPaginatedCollectionData({
              collection_name: colName, page_size: 40, query: searchQuery,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "visualize", collection: colName, records: items.length, durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            if (items.length > 0) {
              // Try to build a bar chart from the records
              const chart = tryBuildBarChart(items, colName, query);
              if (chart) {
                send({ type: "result", id: `viz-${query_id}-${colName}`, user_id, conversation_id, query_id,
                  payload: { type: "bar_chart", objects: [chart],
                    metadata: { collection_name: colName, query_text: query,
                      return_type: "visualization", output_type: "chart" } } });
              } else {
                // Fallback: table display
                send({ type: "result", id: `viz-${query_id}-${colName}`, user_id, conversation_id, query_id,
                  payload: { type: "table", objects: items.slice(0, 20),
                    metadata: { collection_name: colName, query_text: query,
                      return_type: "visualization", output_type: "original" } } });
              }
            }
          } catch (e) {
            plog("RAG_RETRIEVE_ERROR", { tool: "visualize", collection: colName, error: (e as Error).message }, "error");
          }
        }

        toolMessage = wsMsg.chat.reasoningVisualized
          .replace("{records}", String(envRecords.length))
          .replace("{collections}", String(collection_names.length));
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "retrieve_structured") {
        // Structured retrieval — mirrors Base.query tool (status: "Retrieving…")
        // Returns records as typed cards: tickets, products, documents, messages, conversations.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusRetrieving, error: "" } });

        const resultType = decision.displayHint ?? "document";
        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "retrieve_structured", collection: colName, pageSize: 20, resultType });
            const retrieveTs = Date.now();
            const { items } = await weaviateService.getPaginatedCollectionData({
              collection_name: colName, page_size: 20, query: searchQuery,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "retrieve_structured", collection: colName, records: items.length, resultType, durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            if (items.length > 0) {
              // "table" hint → raw flat objects (BoringGenericDisplay / DataTable)
              // "document" hint → map to DocumentPayload for richer card display
              // Everything else → pass raw objects (ticket, product shapes expected by UI)
              const objects = resultType === "document"
                ? items.slice(0, 10).map(i => toDocumentPayload(i as Record<string, unknown>, colName))
                : items.slice(0, 50); // table can show more rows
              send({ type: "result", id: `str-${query_id}-${colName}`, user_id, conversation_id, query_id,
                payload: { type: resultType, objects,
                  metadata: { collection_name: colName, query_text: query,
                    return_type: "objects", output_type: "original" } } });
            }
          } catch (e) {
            plog("RAG_RETRIEVE_ERROR", { tool: "retrieve_structured", collection: colName, error: (e as Error).message }, "error");
          }
        }

        toolMessage = wsMsg.chat.reasoningRetrievedAs
          .replace("{records}", String(envRecords.length))
          .replace("{type}", resultType);
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "web_search") {
        // Web search path — the decision agent chose the internet for this turn.
        // SearXNG is called from here, never from the browser: the instance is
        // gated by Basic auth and its credential must not leave the server.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusSearchingWeb, error: "" } });

        const searchTs = Date.now();
        const outcome = await searchWeb(query, { locale: uiLocale });
        webResults = outcome.results;
        webSearchError = outcome.error;
        plog("WEB_SEARCH", {
          query: query.slice(0, 100),
          results: webResults.length,
          error: webSearchError || undefined,
          durationMs: Date.now() - searchTs,
        }, webSearchError ? "warn" : "info");

        // The outcome text follows the search because its reasoning is the
        // search itself — what was sent to SearXNG and how many pages came back.
        // It becomes the web_search → answer edge reasoning, so the branch is
        // explained in the flow view. Truncated: the panel is 24rem wide.
        const searchedFor = query.length > 80 ? `${query.slice(0, 77)}…` : query;
        toolMessage = (webResults.length > 0
          ? wsMsg.chat.reasoningWebSearched.replace("{results}", String(webResults.length))
          : wsMsg.chat.reasoningWebNone
        ).replace("{query}", () => searchedFor);

        if (webSearchError) {
          // Degrade, don't break: the answer is written from the model's own
          // knowledge and the user is told the web was unavailable.
          send({ type: "status", id: query_id, user_id, conversation_id, query_id,
            payload: { text: wsMsg.chat.webSearchFailed.replace("{error}", webSearchError.slice(0, 120)), error: webSearchError } });
        }

        // Source cards — one per page, so the answer's citations are inspectable.
        if (webResults.length > 0) {
          send({ type: "result", id: `web-${query_id}`, user_id, conversation_id, query_id,
            payload: { type: "document", objects: webResults.map(toWebSourceCard),
              metadata: { collection_name: "Web", query_text: query,
                return_type: "objects", output_type: "original" } } });
        }

        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else {
        // "query" path — mirrors Query tool (status: "Querying…") + Retrieval objects
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusQuerying, error: "" } });

        // ── Pre-embed the query for hybrid vector search ───────────────────
        // Collections ingested with vectorizer:"none" + explicit vectors need the
        // query vector provided explicitly — otherwise Weaviate uses BM25 only.
        // We embed once and reuse across all collection searches in this turn.
        let queryVector: number[] | undefined;
        try {
          const embedModelId = resolveEmbedModel("local", rawSettings ?? {});
          const embedTs = Date.now();
          const vecs = await EmbeddingService.forModel(embedModelId).embed([searchQuery]);
          queryVector = vecs[0];
          plog("QUERY_EMBED_DONE", { model: embedModelId, dims: queryVector?.length, durationMs: Date.now() - embedTs });
        } catch (embedErr) {
          plog("QUERY_EMBED_SKIP", { reason: (embedErr as Error).message }, "warn");
          // Non-fatal: hybrid search falls back to BM25-only
        }

        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "query", collection: colName, method: "hybrid", limit: 20 });
            const retrieveTs = Date.now();
            // Use semantic (hybrid) search for RAG — combines BM25 keywords + vector similarity.
            // This returns only the truly relevant records rather than broad BM25 matches.
            // 20 rather than 10: on a real corpus a specific row (a price, a single incident)
            // often ranks 11–20 and was silently missing from the context. Local models run
            // with a 160K window, so the extra records cost nothing.
            const { items } = await weaviateService.semanticSearch({
              collection_name: colName, query: searchQuery, limit: 20, alpha: 0.6,
              queryVector,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "query", collection: colName, records: items.length, method: "hybrid", durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            // Show only top 5 as source cards in the UI — the rest still feed the LLM context
            // but don't clutter the chat with low-relevance document cards.
            if (items.length > 0) {
              send({ type: "result", id: `res-${query_id}-${colName}`, user_id, conversation_id, query_id,
                payload: { type: "document", objects: items.slice(0, 5).map(i => toDocumentPayload(i as Record<string, unknown>, colName)),
                  metadata: { collection_name: colName, query_text: query,
                    return_type: "objects", output_type: "original" } } });
            }
          } catch (e) {
            const errMsg = (e as Error).message;
            plog("RAG_RETRIEVE_ERROR", { tool: "query", collection: colName, error: errMsg }, "error");
            // Surface search errors as status warnings so the user knows why data is missing
            send({ type: "status", id: query_id, user_id, conversation_id, query_id,
              payload: { text: wsMsg.chat.searchFailed.replace("{collection}", colName).replace("{error}", errMsg.slice(0, 120)), error: errMsg } });
          }
        }

        // If no records at all were retrieved, hint the user — avoids confusing "Data not available" responses
        if (envRecords.length === 0 && collection_names.length > 0) {
          plog("RAG_EMPTY", { collections: collection_names, query: query.slice(0, 100) }, "warn");
        }

        toolMessage = wsMsg.chat.reasoningRetrieved
          .replace("{records}", String(envRecords.length))
          .replace("{collections}", String(collection_names.length));
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });
      }

      // Hop 2 — tool → answer leaf, carrying the outcome as reasoning. Emitted
      // before the answer streams so the reasoning precedes what it explains,
      // and never with reset (only the turn's first edge resets). text_response
      // already closed on its single root → leaf hop above.
      if (decision.tool !== "text_response") {
        sendThinking(toolMessage, decision.tool);
        sendEdge(decision.tool, answeredLeafId, toolMessage || decisionReasoning, false);
      }

      // ── View-environment trace: what the tool actually returned ───────────
      // Upstream exposes a `view_environment` tool the decision agent calls to
      // inspect the records before answering. The records are already in hand
      // here, so the same evidence is emitted from the real outcome instead of
      // costing an extra tool hop — and it goes out before the answer, so the
      // reasoning view reads in the order it happened.
      //
      // Authorization is structural: these records came from this turn's
      // tenant-filtered retrieval, and the payload takes nothing from the
      // client. `buildViewEnvironment` drops credential-shaped columns and
      // redacts every string; the result is live trace only and is never
      // written with the transcript.
      if (decision.tool !== "text_response") {
        const viewPayload = buildViewEnvironment({
          tools: [decision.tool],
          metadata: [
            ["collections", collection_names],
            ["records", envRecords.length],
          ],
          records: envRecords as unknown as Array<Record<string, unknown>>,
        });
        if (viewPayload) {
          send({
            type: "view_environment",
            id: query_id,
            user_id,
            conversation_id,
            query_id,
            payload: viewPayload,
          });
          // Counts only — the preview itself stays out of the logs.
          plog("VIEW_ENVIRONMENT_EMITTED", {
            query_id,
            tool: decision.tool,
            rows: viewPayload.environment_preview.length,
            columns: viewPayload.environment_preview[0]
              ? Object.keys(viewPayload.environment_preview[0]).length
              : 0,
          });
        }
      }

      // ── Build LLM system message from retrieved records ───────────────────
      // For retrieve_structured, the data has already been sent to the frontend
      // as a typed result message — tell the LLM NOT to emit a display_payload
      // block to avoid rendering the table twice.
      //
      // A web_search turn has no knowledge-base records at all, so the "no
      // documents found" notice is suppressed and the pages are passed as the
      // only context section.
      const systemMessage = decision.tool === "web_search"
        ? buildSystemMessage([], uiLocale, agentPersona, {
            emptyNotice: "",
            extraContext: buildWebSearchContext(webResults, { query, error: webSearchError }),
          })
        : buildSystemMessage(envRecords, uiLocale, agentPersona) +
          (decision.tool === "retrieve_structured"
            ? "\n\n**IMPORTANT: The records above have already been rendered as a structured display component in the UI. Do NOT include a display_payload or chart_payload code block in your response. Write a concise text-only summary.**"
            : "");

      // ── Pre-flight: fail fast if no API key is configured ────────────────
      if (!complexEp.apiKey && complexEp.provider !== "local" && complexEp.provider !== "ollama") {
        send({
          type: "error", id: query_id, user_id, conversation_id, query_id,
          payload: {
            text: wsMsg.chat.missingApiKey.replace("{provider}", complexEp.provider),
            error: "missing_api_key",
          },
        });
        return;
      }

      // ── Call LLM with streaming — uses complex endpoint ──────────────────
      let fullResponse = "";
      // Track whether we're inside a <think>...</think> block so we can strip
      // reasoning tokens that local models (Qwen3, DeepSeek-R1) emit before the
      // actual answer. Without this, the user sees the raw thinking chain or
      // gets an empty response when thinking exhausts max_tokens.
      let insideThinkBlock = false;
      // Track if the model sent reasoning_content (pure-thinking model with no content)
      let sawReasoningContentOnly = false;
      let reasoningContentChars = 0;
      // Stream identity: upstream tags every streamed chunk with a stream id and
      // a monotonically increasing index so a client can tell chunks apart from
      // a later turn's and detect gaps. The turn's query id is the stream id.
      let streamIndex = 0;

      // Timeout policy: generous windows for a queued local stack — 5 min to
      // first byte (the gpu gatekeeper may park the request), 2 min between
      // stream chunks. The previous single AbortSignal.timeout(60_000) covered
      // the whole request, so long answers were killed mid-stream at exactly
      // 60s wall-clock ("The operation timed out. Finished in 1m").
      const llmAbort = new AbortController();
      let llmTimer: ReturnType<typeof setTimeout> | undefined;
      const armLlmTimeout = (ms: number) => {
        clearTimeout(llmTimer);
        llmTimer = setTimeout(
          () => llmAbort.abort(new DOMException("The operation timed out.", "TimeoutError")),
          ms,
        );
      };
      let llmStreamTimedOut = false;

      try {
        // Dynamic max_tokens based on the model's actual context window.
        // Cap local-model chat responses at 2048 tokens — 4096 lets repetition
        // collapse loops run for minutes burning tokens on repeated paragraphs.
        // Cloud providers (OpenAI, OpenRouter, Anthropic) keep the full 4096 budget.
        const isLocalProvider = complexEp.provider === "local" || complexEp.provider === "ollama";
        const chatBudget = isLocalProvider ? 2048 : 4096;
        const chatMaxTokens = getMaxOutputTokens(complexEp.model, "chat", chatBudget);
        const contextRecordCount = envRecords.length;
        const contextChars = envRecords.reduce((s, r) => s + String(r.content ?? "").length, 0);

        plog("LLM_CALL_START", {
          model: complexEp.model,
          provider: complexEp.provider,
          url: complexEp.url,
          maxTokens: chatMaxTokens,
          contextRecords: contextRecordCount,
          contextChars,
          tool: decision.tool,
        });
        const llmTs = Date.now();

        const llmHeaders: Record<string, string> = { "Content-Type": "application/json" };
        if (complexEp.apiKey) llmHeaders["Authorization"] = `Bearer ${complexEp.apiKey}`;

        armLlmTimeout(300_000); // time to first byte (queue wait + prefill)
        const llmRes = await fetch(complexEp.url, {
          method: "POST",
          headers: llmHeaders,
          body: JSON.stringify({
            model: complexEp.model, // complex model for actual query answering
            messages: [
              { role: "system", content: systemMessage },
              // ── Smart conversation recall (token-efficient) ─────────────────────
              // Only injects history messages when the user's query references prior context.
              // Fresh questions get zero history tokens. Follow-ups get last 2-4 turns.
              ...buildConversationMessages(query, conversationHistory),
              // /no_think: disables Qwen3/DeepSeek thinking chain — saves tokens for the actual answer.
              // Without this, thinking models fill max_tokens with <think>...</think>
              // and may return empty content.
              { role: "user", content: `/no_think\n${query}` },
            ],
            stream: true,
            max_tokens: chatMaxTokens,
            temperature: 0.5, // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500).
            // Prevents the model from filling max_tokens with <think>...</think> chains
            // and returning empty content. Silently ignored by non-thinking models.
            ...(isLocalProvider ? {
              enable_thinking: false,
              chat_template_kwargs: { enable_thinking: false },
            } : {}),
            // ── Repetition collapse prevention ───────────────────────────────────
            // Local models (Qwen3, DeepSeek) can enter degenerate loops where they
            // repeat the same bullet point 50+ times until max_tokens is exhausted.
            // repetition_penalty > 1.0 penalises re-using the same tokens; supported
            // by llama-server and Ollama — cloud APIs silently ignore unknown fields.
            // frequency_penalty provides a complementary cumulative penalty.
            ...(isLocalProvider
              ? { repetition_penalty: 1.15, frequency_penalty: 0.1 }
              : {}),
          }),
          signal: llmAbort.signal,
        });

        if (!llmRes.ok || !llmRes.body) {
          // Read response body for richer error details
          let errorBody = "";
          try { errorBody = await llmRes.text(); } catch { /* ignore */ }

          if (llmRes.status === 429) {
            const retryAfter = llmRes.headers.get("retry-after") || llmRes.headers.get("x-ratelimit-reset-requests");
            const hint = retryAfter ? ` Retry in ${retryAfter}s.` : " Please wait a moment and try again.";
            throw new Error(`Rate limit reached (429).${hint}\n\nIf this keeps happening, check your API quota in **Settings → AI Configuration**.`);
          } else if (llmRes.status === 401 || llmRes.status === 403) {
            throw new Error(`API authentication failed (${llmRes.status}). Please verify your **${complexEp.provider}** API key in **Settings → AI Configuration**.`);
          } else if (llmRes.status >= 500) {
            throw new Error(`The **${complexEp.provider}** service is temporarily unavailable (${llmRes.status}). Please try again in a moment.`);
          } else {
            const bodyHint = errorBody ? `: ${errorBody.slice(0, 200)}` : "";
            throw new Error(`AI request failed (${llmRes.status})${bodyHint}`);
          }
        }

        // Stream SSE chunks
        const reader = llmRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
          armLlmTimeout(120_000); // idle: only abort when the stream truly stalls
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const stripped = line.replace(/^data:\s*/, "").trim();
            if (!stripped || stripped === "[DONE]") continue;
            try {
              const chunk = JSON.parse(stripped);
              // Some servers (qwen3-thinking, DeepSeek-R1 via OpenRouter) emit the actual
              // answer in `reasoning_content` when thinking is separated from content.
              // Fall back to reasoning_content only when content is absent.
              const rawDelta = chunk?.choices?.[0]?.delta;
              // NEVER stream reasoning_content — it is the model's internal thinking chain.
              // Using it as a delta fallback causes the reasoning to appear in the chat.
              // Only use content. If the model exclusively uses reasoning_content (very rare),
              // it will be caught in the post-stream fullResponse-empty fallback below.
              let delta: string = rawDelta?.content ?? "";
              // Track reasoning_content for diagnostics (never stream it — it's internal chain-of-thought)
              if (rawDelta?.reasoning_content) {
                reasoningContentChars += rawDelta.reasoning_content.length;
                if (!delta) sawReasoningContentOnly = true;
              }
              if (delta) {
                // Strip <think>...</think> blocks from the delta stream.
                // Thinking models may emit these even with /no_think.
                // We track state across chunks since <think> and </think> may
                // arrive in different SSE frames.
                let cleanDelta = "";
                for (let ci = 0; ci < delta.length; ci++) {
                  if (!insideThinkBlock && delta.startsWith("<think>", ci)) {
                    insideThinkBlock = true;
                    ci += "<think>".length - 1; // skip the tag
                    continue;
                  }
                  if (insideThinkBlock && delta.startsWith("</think>", ci)) {
                    insideThinkBlock = false;
                    ci += "</think>".length - 1;
                    continue;
                  }
                  if (!insideThinkBlock) {
                    cleanDelta += delta[ci];
                  }
                }
                delta = cleanDelta;

                if (delta) {
                  fullResponse += delta;
                  // Payload must match ResponsePayload shape for RenderChat to render it
                  send({
                    type: "text",
                    id: query_id,
                    user_id,
                    conversation_id,
                    query_id,
                    stream_id: query_id,
                    stream_index: streamIndex++,
                    payload: {
                      type: "response",
                      metadata: null,
                      objects: [{ text: delta }],
                    },
                  });
                }
              }
            } catch {
              // Malformed SSE chunk — skip
            }
          }
        }
        clearTimeout(llmTimer);
        plog("LLM_CALL_DONE", {
          model: complexEp.model,
          durationMs: Date.now() - llmTs,
          responseLen: fullResponse.length,
          thinkingStripped: insideThinkBlock,
          sawReasoningContentOnly,
          reasoningContentChars,
        });
        // If the model exhausted max_tokens inside a <think> block, the actual answer
        // was never emitted. Distinguish this from a generic empty response so the
        // fallback message can give a more actionable hint.
        if (!fullResponse.trim() && insideThinkBlock) {
          plog("LLM_THINK_OVERFLOW", { model: complexEp.model, maxTokens: chatMaxTokens, reasoningContentChars }, "warn");
        }
        if (!fullResponse.trim() && sawReasoningContentOnly) {
          plog("LLM_REASONING_ONLY", { model: complexEp.model, reasoningContentChars, hint: "Model used reasoning_content but no content — thinking mode not disabled" }, "warn");
        }
      } catch (llmErr) {
        clearTimeout(llmTimer);
        const errMsg = (llmErr as Error).message;
        // Our own abort (connect or idle timeout) sets signal.aborted — handle
        // it apart from provider/auth errors so a stalled-but-partial answer
        // keeps whatever was already streamed.
        if (llmAbort.signal.aborted) {
          if (fullResponse.trim()) {
            llmStreamTimedOut = true;
            plog("LLM_TIMEOUT_PARTIAL", { model: complexEp.model, responseLen: fullResponse.length }, "warn");
          } else {
            plog("LLM_CALL_TIMEOUT", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
            send({ type: "error", id: query_id, user_id, conversation_id, query_id, payload: { text: wsMsg.chat.modelTimedOut, error: "model_timeout" } });
            return;
          }
        } else {
          plog("LLM_CALL_ERROR", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
          send({ type: "error", id: query_id, user_id, conversation_id, query_id, payload: { text: errMsg, error: errMsg } });
          return;
        }
      }

      // Mid-stream timeout with partial content: keep the answer visible and
      // say it was cut short, before it is finalized/persisted below.
      if (llmStreamTimedOut) {
        const cutNote = `\n\n> ⚠️ ${wsMsg.chat.streamCutShort}`;
        fullResponse += cutNote;
        send({
          type: "text",
          id: query_id,
          user_id,
          conversation_id,
          query_id,
          stream_id: query_id,
          stream_index: streamIndex++,
          payload: { type: "response", metadata: null, objects: [{ text: cutNote }] },
        });
      }

      // ── Fallback: empty response guard ────────────────────────────────────
      // If the LLM spent all tokens on thinking or returned nothing, send
      // a visible message so the user doesn't see a blank reply.
      if (!fullResponse.trim()) {
        const fallbackMsg = insideThinkBlock
          ? "The model spent its entire token budget on reasoning and did not produce a final answer. Try switching to a **non-thinking model** in **Settings → AI Configuration**, or ask a shorter question."
          : sawReasoningContentOnly
            ? "The model returned its response in the reasoning channel only (thinking-only output). Please **disable thinking mode** in your local stack or switch to a non-thinking model variant."
            : "I wasn't able to generate a response. This can happen when the model doesn't output to the content channel. Please try again, or **switch to a different model** in **Settings → AI Configuration**.";
        fullResponse = fallbackMsg;
        send({
          type: "text",
          id: query_id,
          user_id,
          conversation_id,
          query_id,
          stream_id: query_id,
          stream_index: streamIndex++,
          payload: {
            type: "response",
            metadata: null,
            objects: [{ text: fallbackMsg }],
          },
        });
      }

      // End-of-stream marker (upstream's `end` chunk): the answer text is
      // complete even though the turn is not — title generation, the audit and
      // persistence all still run. Without this the client could only learn the
      // answer was finished when the whole turn closed, so the streaming
      // affordance outlived the stream it was describing.
      send({
        type: "text",
        id: query_id,
        user_id,
        conversation_id,
        query_id,
        stream_id: query_id,
        stream_end: true,
        // `end` is its own payload type, mirroring upstream's end chunk: a
        // consumer that does not know `stream_end` still cannot mistake this
        // for an empty piece of the answer.
        payload: { type: "end", metadata: null, objects: [] },
      });
      // The answer is final from here on (title generation and persistence
      // happen afterwards), so this is the honest end-of-answer timestamp.
      const answeredAt = Date.now();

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

      // ── Title: generated once on the first turn, preserved afterwards ─────
      // Generated AFTER the answer so it can name the topic rather than echo the
      // prompt, and persisted with the transcript below. Persisting it matters:
      // the transcript used to be saved under the first five words of the latest
      // query, so the sidebar showed a truncated sentence ("chi ha vinto il")
      // that also changed on every turn.
      let storedTitle = "";
      let previousTurns: unknown[] = [];
      try {
        const meta = await weaviateService.loadConversationMeta(user_id, conversation_id);
        storedTitle = meta.title ?? "";
        previousTurns = meta.rebuild;
      } catch { /* non-fatal: treated as a first turn */ }

      const isFirstQuery = previousTurns.length === 0;
      let conversationTitle = storedTitle;
      try {
        // Generate on the first turn — and whenever the stored title is
        // unusable (legacy "Untitled" rows) — but never on later turns, so a
        // good title survives follow-ups and manual renames.
        const needsTitle = isFirstQuery || !storedTitle || storedTitle === "Untitled";
        if (needsTitle) {
          // Build the exchange summary: user Q + AI answer (truncated to save tokens)
          const userExcerpt = query.slice(0, 200);
          const aiExcerpt = fullResponse.slice(0, 300);
          const exchangeSummary = `User: ${userExcerpt}\nAssistant: ${aiExcerpt}`;

          // One title attempt. The cheap model is tried first; a tenant whose
          // base model answers "..." (or parrots the instruction) gets one
          // retry on the capable model rather than a question-echo in the
          // sidebar.
          const askTitle = async (ep: typeof baseEp): Promise<string> => {
            const res = await fetch(ep.url, {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": `Bearer ${ep.apiKey}` },
              body: JSON.stringify({
                model: ep.model,
                messages: [
                  {
                    role: "system",
                    // A JSON contract, not a prose instruction: the gateway routes
                    // "auto" to whatever model is free, and some of them parrot
                    // instructions back ("We need answer title only") instead of
                    // following them. A bare JSON field is far harder to echo, and
                    // sanitizeTitle rejects the echo anyway.
                    content: "Name this chat. Reply with a JSON object like {\"title\":\"Pricing comparison\"} and nothing else.",
                  },
                  // /no_think: disables Qwen3 thinking chain — saves tokens for the actual title.
                  { role: "user", content: `/no_think\n${exchangeSummary}` },
                ],
                max_tokens: 40,
                temperature: 0.3,
              }),
              signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) return "";
            const td = await res.json();
            const raw = td?.choices?.[0]?.message?.content?.trim() ?? "";
            // Accept the JSON contract, or the bare title when the model skipped it.
            const jsonTitle = raw.match(/\{\s*["']title["']\s*:\s*["']([^"']{2,90})["']/i)?.[1];
            return jsonTitle ?? raw;
          };

          let rawTitle = await askTitle(baseEp);
          const usable = sanitizeTitle(rawTitle, "") !== "New chat";
          if (!usable) {
            plog("TITLE_RETRY", { base: baseEp.model, complex: complexEp.model, raw: rawTitle.slice(0, 60) });
            rawTitle = await askTitle(complexEp);
          }
          // Sanitised even on success: models wrap titles in quotes, markdown or
          // a "Title:" label, and the sidebar has room for 7 words.
          conversationTitle = sanitizeTitle(rawTitle, query);
          plog("TITLE_SET", { raw: rawTitle.slice(0, 80), title: conversationTitle, fallback: !usable && sanitizeTitle(rawTitle, "") === "New chat" });
        }
        if (conversationTitle) {
          send({ type: "title", id: query_id, user_id, conversation_id, query_id, payload: { title: conversationTitle, error: "" } });
        }
      } catch {
        // Non-fatal — the turn still persists under the sanitised query.
        conversationTitle = conversationTitle || sanitizeTitle("", query);
      }

      // ── Persist conversation turn ──────────────────────────────────────────
      try {
        // Guests resolve to the showcase tenant so their transcript is persisted
        // like anyone else's — scoped by user_id (their device fingerprint), so
        // it stays private to the device that asked.
        const tenantId = await weaviateService.resolveTenantForUser(user_id);
        if (tenantId) {
          // The assistant turn carries the flow view as structured data, not as
          // transcript messages: `graph` is the immutable snapshot of what could
          // run this turn, `edges` are the hops it actually took (with their
          // reasoning + reset flags), and `preset_id` records which graph preset
          // produced it. Readers treat all of it as optional, and none of it is
          // appended to the message transcript.
          const updatedTree = [
            ...previousTurns,
            { role: "user", content: query, query_id, timestamp: new Date(queryStartedAt).toISOString() },
            {
              role: "assistant",
              content: fullResponse,
              query_id,
              timestamp: new Date(answeredAt).toISOString(),
              tool: decision.tool,
              tool_node: answeredLeafId,
              // Tools that never send a tool-node update (text_response) keep the
              // decision reasoning as their node text, so every turn has one.
              tool_message: toolMessage || decisionReasoning || "",
              reasoning: decisionReasoning,
              // Flow-view snapshot: the graph this turn actually emitted, the
              // traversal it took, and the preset that produced it (the
              // canonical id when a requested preset was rejected). Immutable
              // once written: the preset can be edited later, this turn cannot
              // change what it says. Versioned so a later shape can be migrated.
              graph: activeGraph,
              graph_version: 1,
              edges: turnEdges,
              preset_id: activePresetId,
              base_model: baseEp.model,
              complex_model: complexEp.model,
              collections: collection_names,
              duration_ms: answeredAt - queryStartedAt,
            },
          ];
          await weaviateService.saveTree(
            conversation_id,
            user_id,
            tenantId,
            conversationTitle || sanitizeTitle("", query),
            updatedTree
          );
        }
      } catch {
        // Non-fatal
      }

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
