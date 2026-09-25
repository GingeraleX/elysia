/**
 * The mode a search can actually run in.
 *
 * Upstream says it plainly: a question that was not vectorised may only be
 * asked as a keyword search or a filter-only search (`NonVectorisedQueryOutput`,
 * util.py 153). The reason is mechanical — a vector search needs a vector, and a
 * question with no embedding has none.
 *
 * Here the rule is not a nicety. The tenant's classes are created with
 * `vectorizer:"none"`, so the vector is always the query's own embedding: when
 * the embedder is unavailable the collection has no vector to search with, and
 * the server refuses a hybrid search outright. The degradation is what keeps a
 * turn from failing when the local model cannot be loaded.
 */
import { describe, expect, it } from "bun:test";
import { resolveSearchMode } from "../../src/domain/retrieval/search-mode";

describe("the mode a search runs in", () => {
  it("runs the mode the shape asked for when the question has an embedding", () => {
    expect(resolveSearchMode("hybrid", true)).toEqual({ mode: "hybrid", degraded: false });
    expect(resolveSearchMode("vector", true)).toEqual({ mode: "vector", degraded: false });
  });

  it("runs a keyword search when a hybrid search has no embedding", () => {
    expect(resolveSearchMode("hybrid", false)).toEqual({ mode: "keyword", degraded: true });
  });

  it("runs a keyword search when a vector search has no embedding", () => {
    expect(resolveSearchMode("vector", false)).toEqual({ mode: "keyword", degraded: true });
  });

  it("keeps a keyword search as it is without an embedding", () => {
    expect(resolveSearchMode("keyword", false)).toEqual({ mode: "keyword", degraded: false });
  });

  it("keeps a filter-only search as it is without an embedding", () => {
    expect(resolveSearchMode("filterOnly", false)).toEqual({ mode: "filterOnly", degraded: false });
  });
});
