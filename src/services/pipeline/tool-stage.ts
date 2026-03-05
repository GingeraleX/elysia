import type { AgentDecision } from "../agent-service";
import type { EnvRecord } from "../brain/brain-service";
import { buildSystemMessage, type AgentPersona } from "../brain/brain-service";
import {
  buildWebSearchContext,
  searchWeb,
  toWebSourceCard,
  type WebSearchResult,
} from "../searxng-service";
import type { ModelEndpoint } from "../model-registry";
import { buildViewEnvironment } from "../view-environment";
import { EmbeddingService } from "../embedding-service";
import { resolveEmbedModel } from "../model-registry";
import { toDocumentPayload, tryBuildBarChart } from "./payload-builders";
import { plog } from "../pipeline-logger";
import type { Locale } from "../../locales/types";
import type { ChatTurnService } from "../chat-turn-port";
import type { FrameSender } from "./frame-sender";

interface Messages {
  chat: Record<string, string>;
}

export interface ToolStageInput {
  service: ChatTurnService;
  decision: AgentDecision;
  emit: FrameSender;
  sendEdge: (from: string, to: string, reasoning: string, resetTree: boolean) => void;
  sendThinking: (text: string, tool: string) => void;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  /** Query with the previous question folded in, for follow-ups. */
  searchQuery: string;
  collectionNames: string[];
  locale: Locale;
  messages: Messages;
  agentPersona: AgentPersona;
  answeredLeafId: string;
  decisionReasoning: string;
  complexEndpoint: ModelEndpoint;
  /** Raw tenant settings, read by the embedder resolution. */
  rawSettings: Record<string, unknown> | undefined;
  /**
   * Query embedder for the hybrid search. Defaults to the local
   * sentence-transformer; a turn driven by tests (or a deployment with no
   * local model) injects a stub so retrieving never downloads a model.
   */
  embedQuery?: QueryEmbedder;
}

/** Turns a search query into a vector, or `undefined` to fall back to BM25. */
export type QueryEmbedder = (
  text: string,
  settings: Record<string, unknown> | undefined
) => Promise<number[] | undefined>;

/**
 * Default embedder: the tenant-configured local model, loaded lazily by
 * EmbeddingService and cached per model name for the process lifetime.
 */
const embedWithLocalModel: QueryEmbedder = async (text, settings) => {
  const embedModelId = resolveEmbedModel("local", settings ?? {});
  const vectors = await EmbeddingService.forModel(embedModelId).embed([text]);
  return vectors[0];
};

export type ToolStageResult =
  | { completed: false }
  | {
      completed: true;
      envRecords: EnvRecord[];
      webResults: WebSearchResult[];
      webSearchError: string;
      /** Outcome text shown on the tool node and used as edge reasoning. */
      toolMessage: string;
      systemMessage: string;
    };

/**
 * Run the routed tool and prepare the answer context.
 *
 * Emits the tool -> leaf hop (never with reset), the view-environment trace and
 * the retrieval status frames, then returns the records and system message.
 * A deployment without an API key stops here, as a value rather than a throw.
 */
export async function runToolStage(input: ToolStageInput): Promise<ToolStageResult> {
  const {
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
  } = input;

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
          const embedTs = Date.now();
          queryVector = await (embedQuery ?? embedWithLocalModel)(searchQuery, rawSettings);
          plog("QUERY_EMBED_DONE", { dims: queryVector?.length, durationMs: Date.now() - embedTs });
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
        return { completed: false };
      }

  return {
    completed: true,
    envRecords,
    webResults,
    webSearchError,
    toolMessage,
    systemMessage,
  };
}
