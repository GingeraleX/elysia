/**
 * The shape as the trace carries it.
 *
 * A reader of a saved conversation asks how the question was asked of the
 * database: which collections, which filters, which order. The shape is the
 * answer to that, and this is the function that writes it down.
 *
 * Two facts are kept apart on purpose. The mode the search *ran as* is what
 * happened; the mode it was *asked for* is what was wanted, and the two differ
 * whenever a question could not be embedded and the search had to be asked in
 * words. A trace that carried only the mode that ran would hide that the
 * system's own choice was not the model's.
 */
import { describe, expect, it } from "bun:test";
import { appliedShape } from "../../src/domain/retrieval/shape-display";
import type { QueryShape } from "../../src/domain/retrieval/query-shape";

/** A shape, with the fields a case does not care about left out. */
function shape(overrides: Partial<QueryShape> = {}): QueryShape {
  return {
    collections: ["Orders"],
    searchType: "keyword",
    searchQuery: "big orders",
    sort: undefined,
    filters: [],
    limit: 20,
    ...overrides,
  };
}

describe("the shape in the trace", () => {
  it("carries the collections, the mode, the order and the limit", () => {
    const recorded = appliedShape(
      shape({
        searchType: "filterOnly",
        sort: { propertyName: "primary_value", direction: "descending" },
        limit: 10,
      }),
      { mode: "filterOnly" },
    );

    expect(recorded).toEqual({
      collections: ["Orders"],
      search_type: "filterOnly",
      sort: { property: "primary_value", direction: "descending" },
      limit: 10,
    });
  });

  it("carries no order for a search that had none", () => {
    const recorded = appliedShape(shape(), { mode: "keyword" });

    // Absent, not empty: a reader learns that no order was asked for from the
    // absence of the field, not from a placeholder.
    expect(recorded.sort).toBeUndefined();
    expect("sort" in recorded).toBe(false);
  });

  it("says the mode it was asked for when it could not run that way", () => {
    // The question had no embedding, so the hybrid search could not run and the
    // search was asked in words. The mode that ran and the mode that was asked
    // for are two facts, and the reader is told both.
    const recorded = appliedShape(shape({ searchType: "hybrid" }), { mode: "keyword" });

    expect(recorded.search_type).toBe("keyword");
    expect(recorded.asked_type).toBe("hybrid");
  });

  it("names no other mode when the search ran as it was asked", () => {
    const recorded = appliedShape(shape({ searchType: "keyword" }), { mode: "keyword" });

    expect(recorded.asked_type).toBeUndefined();
  });

  it("says why the model's own shape was not used", () => {
    const recorded = appliedShape(shape({ searchType: "hybrid" }), {
      mode: "keyword",
      fallback: "unreadable",
    });

    expect(recorded.fallback).toBe("unreadable");
  });

  it("says nothing about a fallback when the model's shape was used", () => {
    const recorded = appliedShape(shape(), { mode: "keyword" });

    expect(recorded.fallback).toBeUndefined();
    expect("fallback" in recorded).toBe(false);
  });

  it("says which shape each collection was searched in", () => {
    // "The answer came from Orders" and "the answer came from a paragraph of
    // Orders" are different claims, so the reader is told which one it was.
    const recorded = appliedShape(shape(), {
      mode: "keyword",
      collectionShapes: [
        { collection: "Orders", shape: "chunked" },
        { collection: "Invoices", shape: "plain" },
      ],
    });

    expect(recorded.collection_shapes).toEqual([
      { collection: "Orders", shape: "chunked" },
      { collection: "Invoices", shape: "plain" },
    ]);
  });

  it("says nothing about the shapes when every collection was plain", () => {
    const recorded = appliedShape(shape(), {
      mode: "keyword",
      collectionShapes: [{ collection: "Orders", shape: "plain" }],
    });

    // Absent, not empty: a reader learns that the search was an ordinary one
    // from the absence of the field, not from a list of "plain".
    expect("collection_shapes" in recorded).toBe(false);
  });
});
