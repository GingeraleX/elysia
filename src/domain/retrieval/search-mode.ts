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
 * the server refuses a hybrid search outright ("VectorFromInput was called
 * without vectorizer"). The degradation is what keeps a turn from failing when
 * the local model cannot be loaded.
 *
 * The module knows nothing about Weaviate: it names a mode, and the
 * infrastructure runs it.
 */

import type { SearchType } from "./filter-compiler";

/**
 * The mode a search runs in, and whether it is the one that was asked for.
 *
 * The degradation is carried rather than swallowed: a reader of the turn's
 * trace learns that the search fell back to the words, and why.
 */
export interface ResolvedSearchMode {
  /** The mode to run. */
  readonly mode: SearchType;
  /** Whether the mode asked for was not the mode that could run. */
  readonly degraded: boolean;
}

/**
 * The mode a search can run in.
 *
 * With an embedding the mode asked for runs as it is. Without one, only the
 * two searches that do not rank by meaning survive: the keyword search and the
 * filter-only search.
 */
export function resolveSearchMode(searchType: SearchType, hasVector: boolean): ResolvedSearchMode {
  if (hasVector) return { mode: searchType, degraded: false };
  if (searchType === "keyword" || searchType === "filterOnly") {
    return { mode: searchType, degraded: false };
  }
  return { mode: "keyword", degraded: true };
}
