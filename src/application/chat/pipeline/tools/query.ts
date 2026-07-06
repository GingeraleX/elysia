/**
 * The RAG path: retrieval over the tenant's collections.
 *
 * The default tool, and the only one that both retrieves and produces source
 * documents.
 *
 * The search is not fixed any more: a model is asked for the shape of the
 * question — which collections, which search, which filters, which order — and
 * the tool runs what it says (`shape-search.ts`). A model that cannot be
 * reached leaves the turn with the search it has always run, and a question
 * that cannot be embedded is asked in words: the tenant's collections carry
 * their own vectors, and a hybrid search without one is refused by the server.
 *
 * The search itself lives in `shape-search.ts`, because the document retrieval
 * runs the same one and shows the records as a different card. Two copies of
 * it would drift, and a drift would show up as a filter the query tool
 * understands and the document retrieval does not.
 */

import { parentDocumentsOf } from "../../../../domain/retrieval/parent-documents";
import { toDocumentPayload } from "../payload-builders";
import { nothing, type ToolHandler } from "./tool-contract";
import { runShapeSearch } from "./shape-search";

/** RAG path — mirrors Query tool (status: "Querying…") + Retrieval objects. */
export const queryTool: ToolHandler = async (ctx) => {
  const {
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    collectionNames: collection_names,
    messages: wsMsg,
  } = ctx;

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusQuerying, error: "" },
  });

  // ── The search the shape named ──────────────────────────────────────
  const search = await runShapeSearch({ ctx });

  for (const collection of search.collections) {
    // Two audiences, two shapes: the model reads the chunks — a chunk is the
    // granularity the question was asked at — and the reader is shown the
    // records the chunks came from, with the span of the chunk that answered.
    const cards =
      collection.shape === "chunked" ? parentDocumentsOf(collection.hits) : collection.hits;
    // Show only top 5 as source cards in the UI — the rest still feed the LLM context
    // but don't clutter the chat with low-relevance document cards.
    if (cards.length === 0) continue;
    send({
      type: "result",
      id: `res-${query_id}-${collection.collection}`,
      user_id,
      conversation_id,
      query_id,
      payload: {
        type: "document",
        objects: cards.slice(0, 5).map((card) => toDocumentPayload(card, collection.collection)),
        metadata: {
          collection_name: collection.collection,
          query_text: query,
          return_type: "objects",
          output_type: "original",
        },
      },
    });
  }

  const toolMessage = wsMsg.chat.reasoningRetrieved
    .replace("{records}", String(search.envRecords.length))
    .replace("{collections}", String(collection_names.length));
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusWritingResponse, error: "" },
  });

  return {
    ...nothing(),
    envRecords: search.envRecords,
    toolMessage,
    ...(search.filter ? { filter: search.filter } : {}),
    shape: search.shape,
  };
};
