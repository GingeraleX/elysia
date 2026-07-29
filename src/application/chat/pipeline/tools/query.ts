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
import { asksForChart } from "../../../../domain/display/chart-request";
import {
  chartPayload,
  chartPayloadFence,
  displayPayloadFence,
  toDocumentPayload,
} from "../payload-builders";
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

  // A fan-out branch renders its cards as durable fences in the verbatim
  // answer instead of live frames: a frame is not persisted with the turn,
  // and the merged answer must survive a reload like the ERP table beside it.
  const fences: string[] = [];
  // A reader who asked for a picture gets one: the records that were gathered
  // are drawn, and the cards are left out — they show the same records, and a
  // turn that shows its data twice shows it twice.
  const wantsChart = asksForChart(ctx.query);
  for (const collection of search.collections) {
    // Two audiences, two shapes: the model reads the chunks — a chunk is the
    // granularity the question was asked at — and the reader is shown the
    // records the chunks came from, with the span of the chunk that answered.
    const cards =
      collection.shape === "chunked" ? parentDocumentsOf(collection.hits) : collection.hits;
    // Show only top 5 as source cards in the UI — the rest still feed the LLM context
    // but don't clutter the chat with low-relevance document cards.
    if (cards.length === 0) continue;
    const objects = cards.slice(0, 5).map((card) => toDocumentPayload(card, collection.collection));
    const origin = {
      collection_name: collection.collection,
      query_text: query,
    };
    // A collection whose records cannot be drawn falls back to its cards: the
    // reader asked for a picture of the data, and the data is better than a
    // picture of nothing.
    const chart = wantsChart ? chartPayload(cards, origin, ctx.messages) : null;
    if (ctx.fanout) {
      fences.push(
        chart ? chartPayloadFence(chart) : displayPayloadFence("document", objects, origin),
      );
      continue;
    }
    if (chart) {
      send({
        type: "result",
        id: `res-${query_id}-${collection.collection}`,
        user_id,
        conversation_id,
        query_id,
        payload: chart,
      });
      continue;
    }
    send({
      type: "result",
      id: `res-${query_id}-${collection.collection}`,
      user_id,
      conversation_id,
      query_id,
      payload: {
        type: "document",
        objects,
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
    // In a fan-out the answer is the counter plus one document fence per
    // collection, streamed verbatim and joined with the other sources' own
    // renderings — no model prose over records already shown as cards.
    ...(ctx.fanout ? { deterministicAnswer: [toolMessage, ...fences].join("\n\n") } : {}),
    ...(search.filter ? { filter: search.filter } : {}),
    shape: search.shape,
  };
};
