/**
 * The RAG path: hybrid retrieval over the tenant's collections.
 *
 * The default tool, and the only one that both retrieves and produces source
 * documents. The query embedder is injected (`embedQuery`) so a turn can run
 * without loading a sentence-transformer; when it is absent or declines, the
 * search degrades to BM25 rather than failing.
 */

import { plog } from "../../../../shared/pipeline-logger";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import { toDocumentPayload } from "../payload-builders";
import { embedWithLocalModel, nothing, type ToolHandler } from "./tool-contract";

/** RAG path — mirrors Query tool (status: "Querying…") + Retrieval objects. */
export const queryTool: ToolHandler = async ({
  service: weaviateService,
  emit: send,
  userId: user_id,
  conversationId: conversation_id,
  queryId: query_id,
  query,
  searchQuery,
  collectionNames: collection_names,
  messages: wsMsg,
  rawSettings,
  embedQuery,
}) => {
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusQuerying, error: "" },
  });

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

  const envRecords: EnvRecord[] = [];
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
        collection_name: colName,
        query: searchQuery,
        limit: 20,
        alpha: 0.6,
        queryVector,
      });
      plog("RAG_RETRIEVE_DONE", {
        tool: "query",
        collection: colName,
        records: items.length,
        method: "hybrid",
        durationMs: Date.now() - retrieveTs,
      });
      for (const item of items) envRecords.push(item as EnvRecord);
      // Show only top 5 as source cards in the UI — the rest still feed the LLM context
      // but don't clutter the chat with low-relevance document cards.
      if (items.length > 0) {
        send({
          type: "result",
          id: `res-${query_id}-${colName}`,
          user_id,
          conversation_id,
          query_id,
          payload: {
            type: "document",
            objects: items
              .slice(0, 5)
              .map((i) => toDocumentPayload(i as Record<string, unknown>, colName)),
            metadata: {
              collection_name: colName,
              query_text: query,
              return_type: "objects",
              output_type: "original",
            },
          },
        });
      }
    } catch (e) {
      const errMsg = (e as Error).message;
      plog("RAG_RETRIEVE_ERROR", { tool: "query", collection: colName, error: errMsg }, "error");
      // Surface search errors as status warnings so the user knows why data is missing
      send({
        type: "status",
        id: query_id,
        user_id,
        conversation_id,
        query_id,
        payload: {
          text: wsMsg.chat.searchFailed
            .replace("{collection}", colName)
            .replace("{error}", errMsg.slice(0, 120)),
          error: errMsg,
        },
      });
    }
  }

  // If no records at all were retrieved, hint the user — avoids confusing "Data not available" responses
  if (envRecords.length === 0 && collection_names.length > 0) {
    plog("RAG_EMPTY", { collections: collection_names, query: query.slice(0, 100) }, "warn");
  }

  const toolMessage = wsMsg.chat.reasoningRetrieved
    .replace("{records}", String(envRecords.length))
    .replace("{collections}", String(collection_names.length));
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusWritingResponse, error: "" },
  });

  return { ...nothing(), envRecords, toolMessage };
};
