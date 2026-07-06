/**
 * The aggregation shape — what a turn asked the database to compute.
 *
 * Upstream's `AggregationOutput` (util.py 158) is the model's answer to "what
 * should be counted, summed or averaged, and over what". It is read here the
 * way any untrusted answer is read: field by field, with a refusal for every
 * field that does not fit.
 *
 * The refusals matter more than the reading. A metric that does not fit the
 * property it was asked for is a number the database cannot compute, and running
 * it anyway would answer with something the reader cannot check. So the whole
 * shape is refused and the turn falls back to the aggregation that always works:
 * the count of every record.
 */
import { describe, expect, it } from "bun:test";
import { readAggregationShape } from "../../src/domain/retrieval/aggregation-shape";

/** The schema of the one collection the turn may search. */
const SCHEMA = {
  Orders: { amount: "number", status: "text", paid: "boolean", due: "date", lines: "int" },
} as const;

/** What the shape is read against. */
const CONTEXT = {
  collections: ["Orders"],
  propertyTypes: SCHEMA,
};

describe("the aggregation the model wrote", () => {
  it("is read", () => {
    const outcome = readAggregationShape(
      {
        target_collections: ["Orders"],
        groupby_property: "status",
        float_property_aggregations: [{ property_name: "amount", metrics: ["SUM", "MEAN"] }],
      },
      CONTEXT,
    );

    expect(outcome.authored).toBe(true);
    expect(outcome.shape.collections).toEqual(["Orders"]);
    expect(outcome.shape.groupBy).toBe("status");
    expect(outcome.shape.targets).toEqual([
      { property: "amount", metric: "SUM", kind: "number" },
      { property: "amount", metric: "MEAN", kind: "number" },
    ]);
  });

  it("keeps the filter the model wrote", () => {
    const outcome = readAggregationShape(
      {
        target_collections: ["Orders"],
        filter_buckets: [
          {
            operator: "AND",
            filters: [{ kind: "number", property_name: "amount", operator: ">", value: 500 }],
          },
        ],
      },
      CONTEXT,
    );

    expect(outcome.authored).toBe(true);
    expect(outcome.shape.filters).toEqual([
      {
        kind: "bucket",
        operator: "AND",
        filters: [{ kind: "number", propertyName: "amount", operator: ">", value: 500 }],
      },
    ]);
  });

  it("reads a metric over every kind of property", () => {
    const outcome = readAggregationShape(
      {
        target_collections: ["Orders"],
        integer_property_aggregations: [{ property_name: "lines", metrics: ["COUNT"] }],
        text_property_aggregations: [{ property_name: "status", metrics: ["TOP_OCCURRENCES"] }],
        boolean_property_aggregations: [{ property_name: "paid", metrics: ["PERCENTAGE_TRUE"] }],
        date_property_aggregations: [{ property_name: "due", metrics: ["MAX"] }],
      },
      CONTEXT,
    );

    expect(outcome.authored).toBe(true);
    expect(outcome.shape.targets).toEqual([
      { property: "lines", metric: "COUNT", kind: "integer" },
      { property: "status", metric: "TOP_OCCURRENCES", kind: "text" },
      { property: "paid", metric: "PERCENTAGE_TRUE", kind: "boolean" },
      { property: "due", metric: "MAX", kind: "date" },
    ]);
  });
});

describe("the aggregation that is refused", () => {
  it("is refused when it names a collection the caller may not search", () => {
    const outcome = readAggregationShape({ target_collections: ["Invoices"] }, CONTEXT);

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownCollection");
  });

  it("is refused when it names a property the schema does not have", () => {
    const outcome = readAggregationShape(
      {
        target_collections: ["Orders"],
        float_property_aggregations: [{ property_name: "missing", metrics: ["SUM"] }],
      },
      CONTEXT,
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownProperty");
  });

  it("is refused when the property is not of the kind it was written for", () => {
    const outcome = readAggregationShape(
      {
        target_collections: ["Orders"],
        text_property_aggregations: [{ property_name: "amount", metrics: ["COUNT"] }],
      },
      CONTEXT,
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownProperty");
  });

  it("is refused when the metric does not fit the property", () => {
    const outcome = readAggregationShape(
      {
        target_collections: ["Orders"],
        text_property_aggregations: [{ property_name: "status", metrics: ["SUM"] }],
      },
      CONTEXT,
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownMetric");
  });

  it("is refused when it groups by a property the schema does not have", () => {
    const outcome = readAggregationShape(
      { target_collections: ["Orders"], groupby_property: "missing" },
      CONTEXT,
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownProperty");
  });

  it("is refused when the answer is not a shape at all", () => {
    const outcome = readAggregationShape("I would count the orders.", CONTEXT);

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unreadable");
  });
});

describe("the aggregation that always runs", () => {
  it("counts every record", () => {
    const outcome = readAggregationShape("I would count the orders.", CONTEXT);

    expect(outcome.shape.collections).toEqual(["Orders"]);
    expect(outcome.shape.targets).toEqual([{ metric: "COUNT", kind: "number" }]);
    expect(outcome.shape.filters).toEqual([]);
    expect(outcome.shape.groupBy).toBeUndefined();
  });
});
