/**
 * The aggregation over a collection — the database computes the numbers.
 *
 * Upstream's `_execute_aggregation_over_all` (util.py 1069) asks the database
 * to compute the statistics over a collection and brings the numbers back.
 * There is no sample and no summary on the way: the number in the answer is
 * the number the database computed over every record that matched.
 *
 * Two things are worth saying about what this module does *not* do:
 *
 *   - it does not ask for a vector. An aggregate is computed over records, not
 *     over their neighbours, so a collection with no vectoriser aggregates as
 *     well as any other — upstream's vectorised aggregation is a different
 *     question, and this one is not asked here;
 *   - it does not fetch records. The fifty-row page that used to be summarised
 *     by a model is gone: a statistic computed over a sample is an estimate
 *     wearing the costume of a measurement.
 *
 * The filter is translated here by the same translation the search uses, so
 * there is one filter language in the app: a filter the search understands is
 * a filter the aggregation understands.
 */

import type { WeaviateField } from "weaviate-client";
import type { CompiledFilter } from "../../domain/retrieval/filter-compiler";
import type { AggregationTarget } from "../../domain/retrieval/aggregation-shape";
import type { AggregateGroup } from "../../domain/retrieval/aggregation-result";
import { buildReturnMetrics, readAggregateMetrics } from "./aggregate-metrics";
import { toWeaviateFilter, weaviateFilterBuilder } from "./filter-query";
import type { WeaviateQueryPort } from "./tenant-repository";

/** Rows as the client sees them. */
type Row = Record<string, WeaviateField>;

/**
 * How many groups a split is asked for.
 *
 * Upstream's own limit (util.py 1035): a breakdown of more than two hundred
 * groups is a listing, not an answer to a question about a number.
 */
const GROUP_LIMIT = 200;

/** What one aggregation needs to know. */
export interface CollectionAggregateRequest {
  /** The collection to aggregate. */
  readonly collection_name: string;
  /** What to compute. */
  readonly targets: readonly AggregationTarget[];
  /** The property to split the records by. Absent when they are not split. */
  readonly groupBy?: string | undefined;
  /** The filter to apply, already compiled against the collection's schema. */
  readonly filter?: CompiledFilter | null;
}

/** What one aggregation brought back. */
export interface CollectionAggregateResult {
  /** The groups the aggregate was split into. One group when it was not split. */
  readonly groups: readonly AggregateGroup[];
}

/** The aggregations over a tenant's collections. */
export class CollectionAggregate {
  constructor(private readonly port: WeaviateQueryPort) {}

  /**
   * Compute one aggregate over one collection.
   *
   * The collection's own filter builder is used to translate the filter, for
   * the same reason the search uses it: the builder belongs to the collection
   * the filter is applied to.
   */
  async aggregate(request: CollectionAggregateRequest): Promise<CollectionAggregateResult> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>(request.collection_name);
      const filters = request.filter
        ? toWeaviateFilter(weaviateFilterBuilder(collection.filter), request.filter)
        : undefined;
      const returnMetrics = buildReturnMetrics(request.targets);
      const asked = {
        ...(filters ? { filters } : {}),
        ...(returnMetrics.length > 0 ? { returnMetrics } : {}),
      };

      if (request.groupBy === undefined) {
        const answer = await collection.aggregate.overAll(asked);
        return { groups: [readGroup(answer, request.targets, undefined)] };
      }

      const answers = await collection.aggregate.groupBy.overAll({
        ...asked,
        groupBy: { property: request.groupBy, limit: GROUP_LIMIT },
      });
      return {
        groups: answers.map((answer) => readGroup(answer, request.targets, groupValue(answer))),
      };
    });
  }
}

/** Read one group out of the client's answer. */
function readGroup(
  answer: { properties: unknown; totalCount: number },
  targets: readonly AggregationTarget[],
  group: string | undefined,
): AggregateGroup {
  return {
    ...(group === undefined ? {} : { group }),
    count: answer.totalCount,
    metrics: readAggregateMetrics(targets, answer.properties, answer.totalCount),
  };
}

/**
 * The value the records were grouped by, as the reader sees it.
 *
 * The client groups by a property that may hold a number or a flag as well as
 * a text, and a reader is shown one thing: the value, written out.
 */
function groupValue(answer: { groupedBy?: { value: unknown } }): string | undefined {
  const value = answer.groupedBy?.value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}
