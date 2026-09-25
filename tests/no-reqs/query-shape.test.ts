/**
 * The query shape — what the turn asked the database for.
 *
 * The shape is a model's answer, so it is read the way any untrusted answer is
 * read: field by field, with a refusal for every field that does not fit.
 * These cases pin the three rules that make the shape safe to run:
 *
 *   - a shape that names a collection the caller may not search, a search type
 *     this app does not have, or a filter that cannot be compiled is not run
 *     at all — the turn falls back to the search it always ran;
 *   - a filter whose *kind* does not fit its property is repaired, not refused,
 *     because that is the mistake a model makes when it cannot see the schema;
 *   - a sort is only kept for a search that ranks by relevance no longer.
 */
import { describe, expect, it } from "bun:test";
import {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  fixedQueryShape,
  readQueryShape,
  type QueryShapeContext,
} from "../../src/domain/retrieval/query-shape";

/** Three collections with two different schemas, so the shared one is smaller. */
const SCHEMA = {
  Orders: { primary_value: "number", status: "text", tags: "text[]", created: "date" },
  Invoices: { primary_value: "number", status: "text", tags: "text[]", created: "date" },
  Reports: { primary_value: "number", title: "text" },
} as const;

function context(overrides: Partial<QueryShapeContext> = {}): QueryShapeContext {
  return {
    collections: ["Orders", "Invoices", "Reports"],
    propertyTypes: SCHEMA,
    question: "orders over 500",
    ...overrides,
  };
}

describe("the fixed shape", () => {
  it("is the search the turn always ran", () => {
    expect(fixedQueryShape(["Orders"], "orders over 500")).toEqual({
      collections: ["Orders"],
      searchType: "hybrid",
      searchQuery: "orders over 500",
      sort: undefined,
      filters: [],
      limit: DEFAULT_QUERY_LIMIT,
    });
  });
});

describe("the model's shape", () => {
  it("is read as the turn asked for it", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders"],
        search_type: "filter_only",
        search_query: "big orders",
        sort_by: { property_name: "primary_value", direction: "descending" },
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
        limit: 10,
      },
      context(),
    );

    expect(outcome.authored).toBe(true);
    expect(outcome.fallback).toBeUndefined();
    expect(outcome.shape).toEqual({
      collections: ["Orders"],
      searchType: "filterOnly",
      searchQuery: "big orders",
      sort: { propertyName: "primary_value", direction: "descending" },
      filters: [
        {
          kind: "bucket",
          operator: "AND",
          filters: [{ kind: "number", propertyName: "primary_value", operator: ">", value: 500 }],
        },
      ],
      limit: 10,
    });
  });

  it("falls back to the fixed search when it names a collection the caller may not search", () => {
    const outcome = readQueryShape(
      { target_collections: ["Orders", "Secrets"], search_type: "hybrid" },
      context(),
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownCollection");
    expect(outcome.shape).toEqual(
      fixedQueryShape(["Orders", "Invoices", "Reports"], "orders over 500"),
    );
  });

  it("falls back to the fixed search when it names a search type this app does not have", () => {
    const outcome = readQueryShape(
      { target_collections: ["Orders"], search_type: "telepathy" },
      context(),
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownSearchType");
    expect(outcome.shape.searchType).toBe("hybrid");
  });

  it("falls back to the fixed search when it is not a shape at all", () => {
    const outcome = readQueryShape("I would search for the orders", context());

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unreadable");
    expect(outcome.shape).toEqual(
      fixedQueryShape(["Orders", "Invoices", "Reports"], "orders over 500"),
    );
  });

  it("falls back to the fixed search when its filter cannot be compiled", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders"],
        search_type: "hybrid",
        filter_buckets: [
          {
            operator: "AND",
            filters: [{ kind: "number", property_name: "nonexistent", operator: ">", value: 500 }],
          },
        ],
      },
      context(),
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("uncompilableFilter");
    expect(outcome.shape.filters).toEqual([]);
  });

  it("falls back to the fixed search when its filter names an operator this app does not have", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders"],
        search_type: "hybrid",
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: "~=", value: 500 },
            ],
          },
        ],
      },
      context(),
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("uncompilableFilter");
  });

  it("repairs a filter whose kind does not fit its property", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders"],
        search_type: "hybrid",
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "integer", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
      },
      context(),
    );

    expect(outcome.authored).toBe(true);
    expect(outcome.shape.filters).toEqual([
      {
        kind: "bucket",
        operator: "AND",
        filters: [{ kind: "number", propertyName: "primary_value", operator: ">", value: 500 }],
      },
    ]);
  });

  it("keeps the search query the model wrote, and the question when it wrote none", () => {
    const written = readQueryShape(
      { target_collections: ["Orders"], search_type: "keyword", search_query: "big orders" },
      context(),
    );
    const unwritten = readQueryShape(
      { target_collections: ["Orders"], search_type: "keyword" },
      context(),
    );

    expect(written.shape.searchQuery).toBe("big orders");
    expect(unwritten.shape.searchQuery).toBe("orders over 500");
  });

  it("drops a sort on a search that ranks by relevance", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders"],
        search_type: "hybrid",
        sort_by: { property_name: "primary_value", direction: "ascending" },
      },
      context(),
    );

    expect(outcome.authored).toBe(true);
    expect(outcome.shape.sort).toBeUndefined();
  });

  it("falls back to the fixed search when its sort names a property the schema does not have", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders"],
        search_type: "filter_only",
        sort_by: { property_name: "nonexistent", direction: "ascending" },
      },
      context(),
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownSortProperty");
  });

  it("caps the limit at a hundred and never asks for fewer than one", () => {
    const capped = readQueryShape(
      { target_collections: ["Orders"], search_type: "hybrid", limit: 5000 },
      context(),
    );
    const floored = readQueryShape(
      { target_collections: ["Orders"], search_type: "hybrid", limit: 0 },
      context(),
    );

    expect(capped.shape.limit).toBe(MAX_QUERY_LIMIT);
    expect(floored.shape.limit).toBe(1);
  });

  it("only filters on a property every collection of the shape has", () => {
    const outcome = readQueryShape(
      {
        target_collections: ["Orders", "Reports"],
        search_type: "hybrid",
        filter_buckets: [
          {
            operator: "AND",
            filters: [{ kind: "text", property_name: "status", operator: "=", value: "open" }],
          },
        ],
      },
      context(),
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("uncompilableFilter");
  });
});
