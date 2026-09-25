/**
 * The visualise path: rows in, chart payload out.
 *
 * The chart comes from `tryBuildBarChart`, which declines rather than inventing
 * a chart the data cannot support; the tool then falls back to the record
 * payload so the canvas still shows what was retrieved.
 */

import { plog } from "../../../../shared/pipeline-logger";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import { tryBuildBarChart } from "../payload-builders";
import { nothing, type ToolHandler } from "./tool-contract";

/** Visualize path — mirrors Visualise tool (status: "Visualizing…"). */
export const visualizeTool: ToolHandler = async ({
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
  // Fetches records, tries to build a bar chart; falls back to a table.
  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusVisualizing, error: "" },
  });

  const envRecords: EnvRecord[] = [];
  for (const colName of collection_names) {
    try {
      plog("RAG_RETRIEVE", { tool: "visualize", collection: colName, pageSize: 40 });
      const retrieveTs = Date.now();
      const { items } = await weaviateService.getPaginatedCollectionData({
        collection_name: colName,
        page_size: 40,
        query: searchQuery,
      });
      plog("RAG_RETRIEVE_DONE", {
        tool: "visualize",
        collection: colName,
        records: items.length,
        durationMs: Date.now() - retrieveTs,
      });
      for (const item of items) envRecords.push(item as EnvRecord);
      if (items.length > 0) {
        const chart = tryBuildBarChart(items, colName, query, wsMsg);
        if (chart) {
          send({
            type: "result",
            id: `viz-${query_id}-${colName}`,
            user_id,
            conversation_id,
            query_id,
            payload: {
              type: "bar_chart",
              objects: [chart],
              metadata: {
                collection_name: colName,
                query_text: query,
                return_type: "visualization",
                output_type: "chart",
              },
            },
          });
        } else {
          // Fallback: table display
          send({
            type: "result",
            id: `viz-${query_id}-${colName}`,
            user_id,
            conversation_id,
            query_id,
            payload: {
              type: "table",
              objects: items.slice(0, 20),
              metadata: {
                collection_name: colName,
                query_text: query,
                return_type: "visualization",
                output_type: "original",
              },
            },
          });
        }
      }
    } catch (e) {
      plog(
        "RAG_RETRIEVE_ERROR",
        { tool: "visualize", collection: colName, error: (e as Error).message },
        "error",
      );
    }
  }

  const toolMessage = wsMsg.chat.reasoningVisualized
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
