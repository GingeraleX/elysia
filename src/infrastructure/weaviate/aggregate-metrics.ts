/**
 * The metric vocabulary — from this app's words to the client's, and back.
 *
 * The domain speaks in the metric names upstream uses (`MEAN`, `TOP_OCCURRENCES`);
 * the client speaks in its own (`mean`, `topOccurrencesOccurs`). This module is
 * the only place that knows both, so nothing else in the app has to.
 *
 * The translation is a table and not a guess:
 *
 *   - a metric the client cannot compute over a kind of property is not asked
 *     for, rather than asked for under a name the client would reject;
 *   - two metrics over one property become one request, because the client
 *     builds one field per property and two fields of one name is a query
 *     error;
 *   - a metric that was asked for and did not come back is reported as absent
 *     rather than as zero — a zero is a number the database computed, and this
 *     is not one.
 */

import type { AggregationKind, AggregationMetric } from "@enviria/contracts";
import { metrics, type MetricsInput, type WeaviateField } from "weaviate-client";
import type { AggregationTarget } from "../../domain/retrieval/aggregation-shape";
import type {
  AggregateMetricValue,
  AggregateOccurrence,
} from "../../domain/retrieval/aggregation-result";
import { isRecord } from "../../shared/json-object";

/** Rows as the client sees them. */
type Row = Record<string, WeaviateField>;

/** The client's own names for the metrics over a number or an integer. */
type ClientNumberMetric = "count" | "maximum" | "mean" | "median" | "minimum" | "mode" | "sum";

/** The client's own names for the metrics over a date. */
type ClientDateMetric = "count" | "maximum" | "median" | "minimum" | "mode";

/** The client's own names for the metrics over a boolean. */
type ClientBooleanMetric =
  "count" | "percentageFalse" | "percentageTrue" | "totalFalse" | "totalTrue";

/** The client's own names for the metrics over a text. */
type ClientTextMetric = "count" | "topOccurrencesOccurs" | "topOccurrencesValue";

/**
 * The client's names for the metrics over a number.
 *
 * A date has no sum and no mean because the database cannot compute one: the
 * table is the boundary of what the numbers mean.
 */
const NUMBER_METRICS: Readonly<Partial<Record<AggregationMetric, ClientNumberMetric>>> = {
  MIN: "minimum",
  MAX: "maximum",
  MEAN: "mean",
  MEDIAN: "median",
  MODE: "mode",
  SUM: "sum",
  COUNT: "count",
};

/** The client's names for the metrics over a date. */
const DATE_METRICS: Readonly<Partial<Record<AggregationMetric, ClientDateMetric>>> = {
  MIN: "minimum",
  MAX: "maximum",
  MEDIAN: "median",
  MODE: "mode",
  COUNT: "count",
};

/** The client's names for the metrics over a boolean. */
const BOOLEAN_METRICS: Readonly<Partial<Record<AggregationMetric, ClientBooleanMetric>>> = {
  TOTAL_TRUE: "totalTrue",
  TOTAL_FALSE: "totalFalse",
  PERCENTAGE_TRUE: "percentageTrue",
  PERCENTAGE_FALSE: "percentageFalse",
  COUNT: "count",
};

/** The client's names for the metrics over a text. */
const TEXT_METRICS: Readonly<Partial<Record<AggregationMetric, ClientTextMetric>>> = {
  COUNT: "count",
};

/** The metrics of one property, as one request. */
interface PropertyRequest {
  /** The property the metrics are computed over. */
  readonly property: string;
  /** The kind of the property, which decides how the client computes them. */
  readonly kind: AggregationKind;
  /** The metrics to compute. */
  readonly metrics: AggregationMetric[];
}

/**
 * The metrics the client is asked for, one entry per property.
 *
 * The count of every record is not among them: the client reports it for every
 * aggregate whatever was asked for, so asking for it would ask for it twice.
 */
export function buildReturnMetrics(targets: readonly AggregationTarget[]): MetricsInput<string>[] {
  const requests: MetricsInput<string>[] = [];
  for (const request of groupByProperty(targets)) {
    requests.push(buildRequest(request));
  }
  return requests;
}

/**
 * Read the metrics the database computed.
 *
 * The answer is read as an untrusted value: a field the client did not send is
 * absent, never zero.
 */
export function readAggregateMetrics(
  targets: readonly AggregationTarget[],
  properties: unknown,
  totalCount: number,
): AggregateMetricValue[] {
  const values: AggregateMetricValue[] = [];
  for (const target of targets) {
    if (target.property === undefined) {
      values.push({ metric: target.metric, value: totalCount });
      continue;
    }
    const field = responseField(target.kind, target.metric);
    if (field === undefined) continue;
    const property = readProperty(properties, target.property);
    const raw = property === undefined ? undefined : property[field];
    if (target.metric === "TOP_OCCURRENCES") {
      const occurrences = readOccurrences(raw);
      if (occurrences.length === 0) continue;
      values.push({ property: target.property, metric: target.metric, occurrences });
      continue;
    }
    const value = readScalar(raw);
    if (value === undefined) continue;
    values.push({ property: target.property, metric: target.metric, value });
  }
  return values;
}

/**
 * The metrics of one property, gathered into one request.
 *
 * The client builds one field per property, so two metrics over one property
 * are one request with two flags — and two requests would be two fields of the
 * same name, which the client refuses.
 */
function groupByProperty(targets: readonly AggregationTarget[]): PropertyRequest[] {
  const grouped = new Map<string, PropertyRequest>();
  for (const target of targets) {
    if (target.property === undefined) continue;
    const existing = grouped.get(target.property);
    if (existing === undefined) {
      grouped.set(target.property, {
        property: target.property,
        kind: target.kind,
        metrics: [target.metric],
      });
      continue;
    }
    if (!existing.metrics.includes(target.metric)) existing.metrics.push(target.metric);
  }
  return [...grouped.values()];
}

/** Build the request for one property, in the client's own words. */
function buildRequest(request: PropertyRequest): MetricsInput<string> {
  const builder = metrics<Row>().aggregate(request.property);
  switch (request.kind) {
    case "integer":
      return builder.integer(numberNames(request.metrics));
    case "number":
      return builder.number(numberNames(request.metrics));
    case "text":
      return builder.text(textNames(request.metrics));
    case "boolean":
      return builder.boolean(booleanNames(request.metrics));
    case "date":
      return builder.date(dateNames(request.metrics));
  }
}

/** The client's names for the metrics wanted over a number. */
function numberNames(wanted: readonly AggregationMetric[]): ClientNumberMetric[] {
  const names: ClientNumberMetric[] = [];
  for (const metric of wanted) {
    const name = NUMBER_METRICS[metric];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** The client's names for the metrics wanted over a date. */
function dateNames(wanted: readonly AggregationMetric[]): ClientDateMetric[] {
  const names: ClientDateMetric[] = [];
  for (const metric of wanted) {
    const name = DATE_METRICS[metric];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** The client's names for the metrics wanted over a boolean. */
function booleanNames(wanted: readonly AggregationMetric[]): ClientBooleanMetric[] {
  const names: ClientBooleanMetric[] = [];
  for (const metric of wanted) {
    const name = BOOLEAN_METRICS[metric];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/**
 * The client's names for the metrics wanted over a text.
 *
 * The top occurrences are two flags rather than one: the client is asked for
 * the values and for how often each of them occurred, and it answers with the
 * two together.
 */
function textNames(wanted: readonly AggregationMetric[]): ClientTextMetric[] {
  const names: ClientTextMetric[] = [];
  for (const metric of wanted) {
    if (metric === "TOP_OCCURRENCES") {
      names.push("topOccurrencesOccurs", "topOccurrencesValue");
      continue;
    }
    const name = TEXT_METRICS[metric];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/**
 * The field of the answer a metric comes back in.
 *
 * The client answers with the names it was asked in, except the top
 * occurrences of a text, which it nests under one field of its own.
 */
function responseField(kind: AggregationKind, metric: AggregationMetric): string | undefined {
  if (kind === "text" && metric === "TOP_OCCURRENCES") return "topOccurrences";
  switch (kind) {
    case "integer":
    case "number":
      return NUMBER_METRICS[metric];
    case "text":
      return TEXT_METRICS[metric];
    case "boolean":
      return BOOLEAN_METRICS[metric];
    case "date":
      return DATE_METRICS[metric];
  }
}

/** The answer for one property, when the client sent one. */
function readProperty(properties: unknown, name: string): Record<string, unknown> | undefined {
  if (!isRecord(properties)) return undefined;
  const property = properties[name];
  if (!isRecord(property)) return undefined;
  return property;
}

/** A number or a text, when the answer holds one. */
function readScalar(raw: unknown): number | string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") return raw;
  return undefined;
}

/** The occurrences the answer holds, when it holds any. */
function readOccurrences(raw: unknown): AggregateOccurrence[] {
  if (!Array.isArray(raw)) return [];
  const occurrences: AggregateOccurrence[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const value = entry["value"];
    const count = entry["occurs"];
    if (typeof value !== "string" || typeof count !== "number") continue;
    occurrences.push({ value, count });
  }
  return occurrences;
}
