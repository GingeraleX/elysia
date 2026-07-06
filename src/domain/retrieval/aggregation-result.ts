/**
 * What an aggregation computed — the numbers the database brought back.
 *
 * The shape (`aggregation-shape.ts`) is what was asked for; this is what came
 * back. The two are kept apart because they answer different questions, and a
 * reader who was shown both at once could not tell which was the model's
 * decision and which was the database's arithmetic.
 *
 * The vocabulary lives in the domain because the numbers are read twice: by the
 * model, which has to state them, and by the trace, which has to carry them.
 * The infrastructure fills them in and knows nothing about who reads them.
 */

import type { AggregationMetric } from "@enviria/contracts";

/** One value, and how often it occurred. */
export interface AggregateOccurrence {
  /** The value that occurred. */
  readonly value: string;
  /** How many times it occurred. */
  readonly count: number;
}

/**
 * One metric the database computed.
 *
 * A metric has one value, except the top occurrences of a text: that one has
 * several, and they are the occurrences.
 */
export interface AggregateMetricValue {
  /** The property the metric was computed over. Absent for the count of every record. */
  readonly property?: string;
  /** The metric that was computed. */
  readonly metric: AggregationMetric;
  /** The value the database computed. Absent for a metric of several values. */
  readonly value?: number | string;
  /** The values and their counts, for the top occurrences of a text. */
  readonly occurrences?: readonly AggregateOccurrence[];
}

/**
 * One group of records, and the numbers computed over it.
 *
 * A turn that did not split its records has one group, and that group has no
 * name: there is nothing it was grouped by.
 */
export interface AggregateGroup {
  /** The value of the property the records were grouped by. */
  readonly group?: string;
  /** The number of records the numbers were computed over. */
  readonly count: number;
  /** The numbers themselves. */
  readonly metrics: readonly AggregateMetricValue[];
}

/** One collection's aggregation. */
export interface CollectionAggregation {
  /** The collection the numbers were computed over. */
  readonly collection: string;
  /** The property the records were grouped by. Absent when they were not. */
  readonly groupBy?: string;
  /** The groups the aggregation was split into. */
  readonly groups: readonly AggregateGroup[];
}

/**
 * How many records an aggregation saw.
 *
 * The groups' own counts, added up: a turn that split its records into three
 * groups saw every record those three groups hold.
 */
export function aggregationCount(aggregations: readonly CollectionAggregation[]): number {
  let count = 0;
  for (const aggregation of aggregations) {
    for (const group of aggregation.groups) count += group.count;
  }
  return count;
}

/** How many groups an aggregation produced. */
export function aggregationGroupCount(aggregations: readonly CollectionAggregation[]): number {
  let count = 0;
  for (const aggregation of aggregations) count += aggregation.groups.length;
  return count;
}
