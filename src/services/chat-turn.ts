import { processingMode } from "../routes/api";
import { peekTreeConfig } from "../routes/tree-config";
import {
  buildSystemMessage,
  type AgentPersona,
  type EnvRecord,
} from "./brain/brain-service";
import { sanitizeTitle } from "./conversation-title";
import {
  resolveModelEndpoint,
  getMaxOutputTokens,
  type ModelEndpoint,
} from "./model-registry";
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
}

export async function runChatTurn({
  ws,
  send,
  data,
  weaviateService,
  quotaStore = createQuotaStore(),
  accountStatus = accounts.findStatusById,
  presetLookup = NO_AUTHORED_PRESETS,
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
      });
      if (!tool.completed) return;
      const { envRecords, systemMessage, toolMessage } = tool;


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
