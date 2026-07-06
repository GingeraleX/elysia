/**
 * The aggregation display — what an aggregation looks like when it is shown.
 *
 * The sibling of the shape display (`shape-display.ts`): a search is shown as it
 * was asked for, and so is an aggregation. A reader of a saved conversation asks
 * what the database computed — which collections, which metrics, over how many
 * records, and how the records were split — and this is what the trace carries
 * so the panel can answer it.
 *
 * Two things are kept apart. The metrics are what the turn asked the database
 * to compute, and they are the shape's; the count and the groups are what came
 * back, and they are the numbers'. A reader who was shown only the metrics
 * would not know whether the numbers came from one record or from a million, and
 * a reader who was shown only the count would not know what was counted.
 *
 * Nothing is invented here. An aggregation that computed nothing has nothing to
 * show, so it is not shown at all.
 */

import type { AppliedAggregation } from "@enviria/contracts";
import type { AggregationShape } from "./aggregation-shape";
import { aggregationCount, type CollectionAggregation } from "./aggregation-result";

/**
 * The aggregation a turn ran, as the trace carries it.
 *
 * `null` when the turn computed nothing: an aggregation that failed has no
 * metrics to show and no numbers to show them over, and a reader is better off
 * with the step's own kind than with an empty aggregation.
 */
export function appliedAggregation(
  shape: AggregationShape,
  aggregations: readonly CollectionAggregation[],
): AppliedAggregation | null {
  if (aggregations.length === 0) return null;
  return {
    // The collections the numbers came from: a collection whose filter could
    // not be compiled was left out of the aggregation, so it is not one of
    // them.
    collections: aggregations.map((aggregation) => aggregation.collection),
    metrics: shape.targets.map((target) => ({
      ...(target.property === undefined ? {} : { property: target.property }),
      metric: target.metric,
    })),
    ...(shape.groupBy === undefined ? {} : { group_by: shape.groupBy }),
    groups: aggregations.reduce((total, aggregation) => total + aggregation.groups.length, 0),
    count: aggregationCount(aggregations),
  };
}
