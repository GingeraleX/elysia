/**
 * The aggregation path: the database computes the numbers.
 *
 * The tool used to fetch a page of fifty records per collection and hand them
 * to the model to summarise. That is a statistic computed over a sample, and a
 * reader cannot detect one: the number in the answer was the model's estimate
 * of a number, wearing the costume of a measurement. The page is gone — there
 * is no fallback that quietly returns an estimate, because that is the defect
 * this path exists to remove.
 *
 * What runs now is the database's own aggregation, over every record that
 * matched the filter R7's compiler built. The numbers reach the model as the
 * context it reads, so the answer states what the database computed rather
 * than what a model made of fifty rows.
 *
 * The aggregation is also one of the four retrieval strategies, so the work
 * lives in a function the strategy can call with a schema it has already read:
 * two copies of an aggregation would compute two different sets of numbers.
 */

import { plog } from "../../../../shared/pipeline-logger";
import { buildAggregationContext } from "../../../../domain/brain/aggregation-context";
import {
  aggregationCount,
  type CollectionAggregation,
} from "../../../../domain/retrieval/aggregation-result";
import { appliedAggregation } from "../../../../domain/retrieval/aggregation-display";
import { appliedFilter } from "../../../../domain/retrieval/filter-display";
import type { PropertyTypes } from "../../../../domain/retrieval/filter-model";
import { planAggregation } from "./aggregation-plan";
import { toAggregationRows } from "../payload-builders";
import { nothing, type ToolContext, type ToolHandler, type ToolOutcome } from "./tool-contract";

/** Aggregation path — mirrors Aggregate tool (status: "Aggregating…"). */
export const aggregateTool: ToolHandler = async (ctx) => {
  const {
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    messages: wsMsg,
  } = ctx;

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusAggregating, error: "" },
  });

  const outcome = await aggregateWithSchema(ctx);

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusWritingResponse, error: "" },
  });

  return outcome;
};

/**
 * The aggregation, with the schema the caller has already read.
 *
 * The schema is read from the database when the caller has not read it: a
 * model cannot aggregate a metric over a property it does not know exists. A
 * caller that read the schema for another reason passes it here rather than
 * paying for the read twice.
 *
 * The status frames are not sent here: they belong to the caller, which is
 * either the tool or the strategy that runs it, and each of them says what
 * the reader is waiting for.
 */
export async function aggregateWithSchema(
  ctx: ToolContext,
  schema?: Readonly<Record<string, PropertyTypes>>,
): Promise<ToolOutcome> {
  const {
    service: weaviateService,
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    searchQuery,
    collectionNames: collection_names,
    messages: wsMsg,
    baseEndpoint,
    recorder,
    signal,
  } = ctx;

  // ── The shape of the aggregation ──────────────────────────────────────
  // What to compute, over which collections, with which filter. The model is
  // asked for the shape; the plan is what the turn runs, whether or not the
  // model answered.
  const plan = await planAggregation({
    service: weaviateService,
    endpoint: baseEndpoint,
    question: searchQuery,
    collectionNames: collection_names,
    ...(schema ? { schema } : {}),
    ...(recorder ? { recorder } : {}),
    ...(signal ? { signal } : {}),
  });
  plog("AGGREGATION_PLAN", {
    authored: plan.authored,
    ...(plan.fallback ? { fallback: plan.fallback } : {}),
    collections: plan.collections.map((collection) => collection.name),
    metrics: plan.shape.targets.map((target) => target.metric),
    ...(plan.shape.groupBy === undefined ? {} : { groupBy: plan.shape.groupBy }),
  });

  const aggregations: CollectionAggregation[] = [];
  for (const collection of plan.collections) {
    const colName = collection.name;
    try {
      plog("RAG_AGGREGATE", { tool: "aggregate", collection: colName });
      const aggregateStartedAt = Date.now();
      const result = await weaviateService.aggregateCollection({
        collection_name: colName,
        targets: plan.shape.targets,
        ...(plan.shape.groupBy === undefined ? {} : { groupBy: plan.shape.groupBy }),
        filter: collection.filter,
      });
      plog("RAG_AGGREGATE_DONE", {
        tool: "aggregate",
        collection: colName,
        groups: result.groups.length,
        durationMs: Date.now() - aggregateStartedAt,
      });
      const aggregation: CollectionAggregation = {
        collection: colName,
        ...(plan.shape.groupBy === undefined ? {} : { groupBy: plan.shape.groupBy }),
        groups: result.groups,
      };
      aggregations.push(aggregation);
      // The numbers the chat shows: one row per group, with the metric in a
      // column of its own. There are no records to show — the turn computed
      // statistics, not documents.
      const rows = toAggregationRows(aggregation);
      if (rows.length > 0) {
        send({
          type: "result",
          id: `agg-${query_id}-${colName}`,
          user_id,
          conversation_id,
          query_id,
          payload: {
            type: "table",
            objects: rows,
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
        "RAG_AGGREGATE_ERROR",
        { tool: "aggregate", collection: colName, error: (e as Error).message },
        "error",
      );
    }
  }

  // The numbers, as the model reads them. A turn whose aggregation failed has
  // no statistics to give, and an empty context says that better than a
  // section with nothing in it.
  const extraContext = buildAggregationContext(aggregations);
  // The filter the aggregation applied, as the reader sees it: what was asked
  // for, not what the compiler coerced it into. The same display the search
  // uses, so a filter reads the same in both places.
  const filter = appliedFilter(plan.shape.filters);
  // What was computed, over how many records, and how the records were split.
  // The trace carries it, so a reader of a saved turn sees the aggregation and
  // not a summary of it.
  const aggregation = appliedAggregation(plan.shape, aggregations);
  const toolMessage = wsMsg.chat.reasoningAggregated.replace(
    "{records}",
    String(aggregationCount(aggregations)),
  );

  return {
    ...nothing(),
    toolMessage,
    extraContext,
    ...(filter ? { filter } : {}),
    ...(aggregation ? { aggregation } : {}),
  };
}
