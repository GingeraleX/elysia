/**
 * The aggregation shape — what a turn asked the database to compute.
 *
 * Upstream's `AggregationOutput` (util.py 158) is the model's answer to "what
 * should be counted, summed or averaged, over what, and split how". It is read
 * here the way any untrusted answer is read: field by field, with a refusal for
 * every field that does not fit.
 *
 * Three refusals matter, and each is a refusal of the whole shape rather than of
 * one field:
 *
 *   - a collection the caller may not aggregate is not aggregated;
 *   - a property the schema does not have — or has as another kind — cannot be
 *     aggregated, because the metric would be computed over nothing;
 *   - a metric the property cannot bear (a sum over a text) is not a number the
 *     database can compute, and answering with something else would be a lie.
 *
 * A refused shape leaves the turn with the aggregation that always works: the
 * count of every record. That is a number the database computed, like every
 * other one, and it is never an estimate.
 *
 * The shape knows nothing about Weaviate and nothing about how the model was
 * asked. The authoring — the model call, the prompt, the fallback — lives in
 * the application layer.
 */

import {
  AGGREGATION_METRICS_BY_KIND,
  type AggregationKind,
  type AggregationMetric,
  type ShapeFallback,
} from "@enviria/contracts";
import { isRecord } from "../../shared/json-object";
import type { PropertyTypes } from "./filter-model";
import { readCollectionNames, readFilterNodes } from "./shape-fields";
import { sharedSchema } from "./shared-schema";
import type { FilterNode } from "./filter-model";

/**
 * Why the model's own shape was not used.
 *
 * A fact rather than a sentence: the trace carries it and the reader renders
 * it in their own language. The vocabulary is the search shape's, because the
 * two shapes fail in the same ways and a reader should not have to learn two
 * sets of reasons.
 */
export type { ShapeFallback };

/**
 * One thing to compute.
 *
 * A property and a metric: the metric is computed over the property, and the
 * property's kind is what says whether the metric can be computed over it.
 */
export interface AggregationTarget {
  /** The property to compute over. Absent for the count of every record. */
  readonly property?: string;
  /** The metric to compute. */
  readonly metric: AggregationMetric;
  /** The kind of the property the metric fits. */
  readonly kind: AggregationKind;
}

/**
 * What the turn asked the database to compute.
 *
 * The shape is what was asked for, not what came back: the numbers are the
 * answer's business, and the shape is the question's.
 */
export interface AggregationShape {
  /** The collections to aggregate. */
  readonly collections: readonly string[];
  /** The filters to apply. */
  readonly filters: readonly FilterNode[];
  /** The property to group by. Absent when the records are not grouped. */
  readonly groupBy: string | undefined;
  /** What to compute. */
  readonly targets: readonly AggregationTarget[];
}

/**
 * What the shape is read against.
 *
 * The collections are the ones the caller may aggregate — the shape may not
 * name another — and the property types are the tenant's *current* schema, read
 * from the database rather than remembered, because a model cannot aggregate a
 * property it does not know exists.
 */
export interface AggregationShapeContext {
  /** The collections the caller may aggregate. */
  readonly collections: readonly string[];
  /** The property types of each collection, by collection name. */
  readonly propertyTypes: Readonly<Record<string, PropertyTypes>>;
}

/**
 * What came of reading the model's answer.
 *
 * The shape is always there — a turn always has an aggregation to run — and the
 * outcome says whether it is the model's own shape or the fallback.
 */
export interface AggregationShapeOutcome {
  /** The shape the turn runs. */
  readonly shape: AggregationShape;
  /** Whether the model's own shape was honoured. */
  readonly authored: boolean;
  /** Why the model's own shape was not used. Absent when it was. */
  readonly fallback?: ShapeFallback;
}

/**
 * The aggregation a turn runs when it has no shape of its own.
 *
 * The count of every record: the one aggregation the database can always
 * compute, over any collection, with any schema.
 */
export function fixedAggregationShape(collections: readonly string[]): AggregationShape {
  return {
    collections,
    filters: [],
    groupBy: undefined,
    targets: [{ metric: "COUNT", kind: "number" }],
  };
}

/**
 * Read the model's answer as an aggregation shape.
 *
 * The answer is read field by field, and the first field that does not fit
 * ends the reading: the shape the model wrote cannot be half-trusted, so the
 * turn runs the aggregation it always ran instead.
 */
export function readAggregationShape(
  raw: unknown,
  context: AggregationShapeContext,
): AggregationShapeOutcome {
  const fallback = (reason: ShapeFallback): AggregationShapeOutcome => ({
    shape: fixedAggregationShape(context.collections),
    authored: false,
    fallback: reason,
  });

  if (!isRecord(raw)) return fallback("unreadable");

  const collections = readCollectionNames(raw.target_collections);
  if (collections === null) return fallback("unreadable");
  if (!collections.every((name) => context.collections.includes(name))) {
    return fallback("unknownCollection");
  }

  const filters = readFilterNodes(raw.filter_buckets);
  if (filters === null) return fallback("uncompilableFilter");

  const schema = sharedSchema(collections, context.propertyTypes);

  const groupBy = readGroupBy(raw.groupby_property, schema);
  if (!groupBy.ok) return fallback(groupBy.reason);

  const targets = readTargets(raw, schema);
  if (!targets.ok) return fallback(targets.reason);

  return {
    shape: {
      collections,
      filters,
      groupBy: groupBy.value,
      targets: targets.value,
    },
    authored: true,
  };
}

/** The result of reading one field of the answer. */
type Read<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ShapeFallback };

/**
 * The property to group by.
 *
 * A group-by on a property the schema does not have would group by nothing, so
 * the shape is refused rather than run: the count it would report would be the
 * count of everything, wearing the costume of a breakdown.
 */
function readGroupBy(value: unknown, schema: PropertyTypes): Read<string | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, reason: "unknownProperty" };
  }
  const name = value.trim();
  const type = schema[name];
  if (type === undefined || String(type).endsWith("[]")) {
    return { ok: false, reason: "unknownProperty" };
  }
  return { ok: true, value: name };
}

/**
 * The lists the model writes its metrics in, and the kind each list is for.
 *
 * Upstream's five lists (`integer_property_aggregations` and the rest), kept:
 * the list a metric is written in is what says what kind of property it was
 * meant for, and the kind is what decides whether the metric fits.
 */
const KIND_BY_LIST: readonly (readonly [string, AggregationKind])[] = [
  ["integer_property_aggregations", "integer"],
  ["float_property_aggregations", "number"],
  ["text_property_aggregations", "text"],
  ["boolean_property_aggregations", "boolean"],
  ["date_property_aggregations", "date"],
];

/** What to compute, read from the five lists the model wrote. */
function readTargets(
  raw: Record<string, unknown>,
  schema: PropertyTypes,
): Read<AggregationTarget[]> {
  const targets: AggregationTarget[] = [];
  for (const [list, kind] of KIND_BY_LIST) {
    const entries = raw[list];
    if (entries === undefined || entries === null) continue;
    if (!Array.isArray(entries)) return { ok: false, reason: "unreadable" };
    for (const entry of entries) {
      const read = readTarget(entry, kind, schema);
      if (!read.ok) return { ok: false, reason: read.reason };
      targets.push(...read.value);
    }
  }
  return { ok: true, value: targets };
}

/**
 * One metric, read.
 *
 * A list of metrics becomes one target each: a property may be counted and
 * summed at once, and the two are two facts rather than one.
 */
function readTarget(
  entry: unknown,
  kind: AggregationKind,
  schema: PropertyTypes,
): Read<AggregationTarget[]> {
  if (!isRecord(entry)) return { ok: false, reason: "unreadable" };
  const propertyName = entry.property_name;
  if (typeof propertyName !== "string" || propertyName.trim() === "") {
    return { ok: false, reason: "unknownProperty" };
  }
  const name = propertyName.trim();
  const type = schema[name];
  if (type === undefined) return { ok: false, reason: "unknownProperty" };
  if (KIND_BY_TYPE[String(type)] !== kind) return { ok: false, reason: "unknownProperty" };

  const metrics = entry.metrics;
  if (!Array.isArray(metrics) || metrics.length === 0) {
    return { ok: false, reason: "unreadable" };
  }
  const allowed = new Map<string, AggregationMetric>(
    AGGREGATION_METRICS_BY_KIND[kind].map((metric) => [metric, metric]),
  );
  const targets: AggregationTarget[] = [];
  for (const metric of metrics) {
    if (typeof metric !== "string") return { ok: false, reason: "unknownMetric" };
    const known = allowed.get(metric);
    if (known === undefined) return { ok: false, reason: "unknownMetric" };
    targets.push({ property: name, metric: known, kind });
  }
  return { ok: true, value: targets };
}

/**
 * The kind of property each scalar type is.
 *
 * A list property has no kind here: there is no metric over a list, so a
 * property that holds one is refused rather than aggregated.
 */
const KIND_BY_TYPE: Readonly<Record<string, AggregationKind>> = {
  int: "integer",
  number: "number",
  text: "text",
  boolean: "boolean",
  date: "date",
};
