/**
 * The structured-retrieval path: `Base.query`'s dump, rendered as documents.
 *
 * The first page of each collection plus the class's own shape, so the canvas
 * can draw the table without a second round trip per collection.
 */

import { plog } from "../../../../shared/pipeline-logger";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import { toDocumentPayload } from "../payload-builders";
import { nothing, type ToolHandler } from "./tool-contract";

/** Structured retrieval — mirrors Base.query tool (status: "Retrieving…"). */
export const retrieveStructuredTool: ToolHandler = async ({
  service: weaviateService,
  decision,
  emit: send,
  userId: user_id,
  conversationId: conversation_id,
  queryId: query_id,
  query,
  searchQuery,
  collectionNames: collection_names,
  messages: wsMsg,
}) => {
  // Returns records as typed cards: tickets, products, documents, messages, conversations.
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusRetrieving, error: "" },
  });

  const resultType = decision.displayHint ?? "document";
  const envRecords: EnvRecord[] = [];
  for (const colName of collection_names) {
    try {
      plog("RAG_RETRIEVE", {
        tool: "retrieve_structured",
        collection: colName,
        pageSize: 20,
        resultType,
      });
      const retrieveTs = Date.now();
      const { items } = await weaviateService.getPaginatedCollectionData({
        collection_name: colName,
        page_size: 20,
        query: searchQuery,
      });
      plog("RAG_RETRIEVE_DONE", {
        tool: "retrieve_structured",
        collection: colName,
        records: items.length,
        resultType,
        durationMs: Date.now() - retrieveTs,
      });
      for (const item of items) envRecords.push(item as EnvRecord);
      if (items.length > 0) {
        // "table" hint → raw flat objects (BoringGenericDisplay / DataTable)
        // "document" hint → map to DocumentPayload for richer card display
        // Everything else → pass raw objects (ticket, product shapes expected by UI)
        const objects =
          resultType === "document"
            ? items
                .slice(0, 10)
                .map((i) => toDocumentPayload(i as Record<string, unknown>, colName))
            : items.slice(0, 50); // table can show more rows
        send({
          type: "result",
          id: `str-${query_id}-${colName}`,
          user_id,
          conversation_id,
          query_id,
          payload: {
            type: resultType,
            objects,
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
      plog(
        "RAG_RETRIEVE_ERROR",
        { tool: "retrieve_structured", collection: colName, error: (e as Error).message },
        "error",
      );
    }
  }

  const toolMessage = wsMsg.chat.reasoningRetrievedAs
    .replace("{records}", String(envRecords.length))
    .replace("{type}", resultType);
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
