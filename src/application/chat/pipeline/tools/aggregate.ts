/**
 * The aggregation path: a large page per collection, handed to the model to
 * summarise rather than to quote.
 *
 * Page size is 50 because statistics need a distribution and 50 was what the
 * Aggregate tool read; raising it silently changes what every aggregate answer
 * is computed from, which is why the dispatch test pins it.
 */

import { plog } from "../../../../shared/pipeline-logger";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import { nothing, type ToolHandler } from "./tool-contract";

/** Aggregation path — mirrors Aggregate tool (status: "Aggregating…"). */
export const aggregateTool: ToolHandler = async ({
  service: weaviateService,
  emit: send,
  userId: user_id,
  conversationId: conversation_id,
  queryId: query_id,
  query,
  searchQuery,
  collectionNames: collection_names,
  messages: wsMsg,
}) => {
  // Fetches larger page and lets the LLM summarize statistics.
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusAggregating, error: "" },
  });

  const envRecords: EnvRecord[] = [];
  for (const colName of collection_names) {
    try {
      plog("RAG_RETRIEVE", { tool: "aggregate", collection: colName, pageSize: 50 });
      const retrieveTs = Date.now();
      const { items } = await weaviateService.getPaginatedCollectionData({
        collection_name: colName,
        page_size: 50,
        query: searchQuery,
      });
      plog("RAG_RETRIEVE_DONE", {
        tool: "aggregate",
        collection: colName,
        records: items.length,
        durationMs: Date.now() - retrieveTs,
      });
      for (const item of items) envRecords.push(item as EnvRecord);
      if (items.length > 0) {
        send({
          type: "result",
          id: `agg-${query_id}-${colName}`,
          user_id,
          conversation_id,
          query_id,
          payload: {
            type: "table",
            objects: items.slice(0, 50),
            metadata: {
              collection_name: colName,
              query_text: query,
              return_type: "aggregation",
              output_type: "original",
            },
          },
        });
      }
    } catch (e) {
      plog(
        "RAG_RETRIEVE_ERROR",
        { tool: "aggregate", collection: colName, error: (e as Error).message },
        "error",
      );
    }
  }

  const toolMessage = wsMsg.chat.reasoningAggregated.replace(
    "{records}",
    String(envRecords.length),
  );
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
