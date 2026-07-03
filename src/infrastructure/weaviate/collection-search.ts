/**
 * The search modes — how a turn's question reaches the database.
 *
 * Upstream's `_handle_search` (util.py 568) runs one of four searches: the
 * objects themselves for a filter-only question, a hybrid search for the words
 * and the meaning together, a vector search for the meaning alone, and a
 * keyword search for the words alone. The sort belongs to the filter-only
 * search and to nothing else, because a search that ranks by relevance has an
 * order of its own.
 *
 * This module runs the search and nothing else. Which search to run is decided
 * before it — by the domain's mode resolution — so the module is faithful: it
 * runs the mode it is given, with the filter it is given, and it brings the
 * records back.
 *
 * Two of the four searches are not upstream's, because this app's collections
 * carry their own vectors:
 *
 *   - the vector search is a `nearVector` over the query's embedding, not a
 *     `nearText`: a class with `vectorizer:"none"` has no vectoriser to turn
 *     the text into a vector, so upstream's spelling cannot run here;
 *   - the hybrid search carries the query's embedding explicitly, for the same
 *     reason.
 *
 * The keyword search names no properties: Weaviate then searches the text
 * properties itself, and naming them is where a `text[]` property turns into a
 * query error.
 *
 * The collection is opened without a property type of its own, which is what
 * lets the search ask for references: a chunk class points at the record it
 * came from, and a hit that does not carry that link cannot be shown with the
 * record behind it. The client's typed collections can only name the reference
 * properties they were declared with, and this app's classes are declared at
 * run time.
 */

import { Sorting } from "weaviate-client";
import type { Collection, WeaviateNonGenericObject } from "weaviate-client";
import type {
  CompiledFilter,
  CompiledSort,
  SearchType,
} from "../../domain/retrieval/filter-compiler";
import { HIT_REFERENCES_KEY } from "../../domain/retrieval/chunk-hit";
import type { Row } from "./collection-row-fields";
import { toWeaviateFilter, weaviateFilterBuilder } from "./filter-query";
import type { WeaviateQueryPort } from "./tenant-repository";

/** What one search needs to know. */
export interface CollectionSearchRequest {
  /** The collection to search. */
  readonly collection_name: string;
  /** How to search it. */
  readonly mode: SearchType;
  /** The text to search for. Empty for a filter-only search. */
  readonly query: string;
  /** The query's embedding, for the searches that rank by meaning. */
  readonly queryVector?: number[];
  /** How many records to ask for. */
  readonly limit: number;
  /** The filter to apply, already compiled against the collection's schema. */
  readonly filter?: CompiledFilter | null;
  /** The order to ask for. Only a filter-only search honours it. */
  readonly sort?: CompiledSort | null;
  /** The weight of the meaning in a hybrid search. */
  readonly alpha?: number;
  /**
   * The reference properties to bring back with every record.
   *
   * A chunk class carries a link to the record it came from; asking for that
   * link is what lets a hit be shown with the record behind it.
   */
  readonly returnReferences?: readonly string[];
}

/** What one search brought back. */
export interface CollectionSearchResult {
  /** The records, with their uuid and their score. */
  readonly items: unknown[];
}

/**
 * The weight of the meaning in a hybrid search.
 *
 * The value this app has always used: the words carry a little more than the
 * meaning, because a question's own words are usually the rarer ones.
 */
const DEFAULT_ALPHA = 0.6;

/** The metadata the ranked searches bring back. */
const RANKED_METADATA = ["distance", "score"] as const;

/** The searches over a tenant's collections. */
export class CollectionSearch {
  constructor(private readonly port: WeaviateQueryPort) {}

  /**
   * Run one search over one collection.
   *
   * The filter is translated here rather than by the caller: the translation
   * needs the collection's own filter builder, and the builder is the
   * collection's.
   */
  async search(request: CollectionSearchRequest): Promise<CollectionSearchResult> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get(request.collection_name);
      const filters = request.filter
        ? toWeaviateFilter(weaviateFilterBuilder(collection.filter), request.filter)
        : undefined;
      const sort = this.sortFor(request);
      const objects = await this.run(collection, request, filters, sort);
      return {
        items: objects.map((object) => ({
          ...object.properties,
          _uuid: object.uuid,
          _distance: object.metadata?.distance,
          _score: object.metadata?.score,
          ...(request.returnReferences ? { [HIT_REFERENCES_KEY]: object.references } : {}),
        })),
      };
    });
  }

  /**
   * The references the search is asked to bring back.
   *
   * `undefined` when the search named none, so a search that wants no reference
   * asks for none at all rather than for an empty list.
   */
  private referencesFor(
    request: CollectionSearchRequest,
  ): { readonly linkOn: string }[] | undefined {
    if (!request.returnReferences || request.returnReferences.length === 0) return undefined;
    return request.returnReferences.map((linkOn) => ({ linkOn }));
  }

  /**
   * The order the search is asked for.
   *
   * Only a filter-only search takes one: a search that ranks by relevance has
   * an order of its own, and a sort on top of it would either be ignored or
   * quietly change what "relevant" means.
   */
  private sortFor(request: CollectionSearchRequest): Sorting<Row> | undefined {
    if (request.mode !== "filterOnly" || request.sort === undefined || request.sort === null) {
      return undefined;
    }
    return new Sorting<Row>().byProperty(request.sort.property, request.sort.ascending);
  }

  /** Run the search the request asked for. */
  private async run(
    collection: Collection<undefined, string, undefined>,
    request: CollectionSearchRequest,
    filters: ReturnType<typeof toWeaviateFilter> | undefined,
    sort: Sorting<Row> | undefined,
  ): Promise<WeaviateNonGenericObject[]> {
    const limit = request.limit;
    const references = this.referencesFor(request);
    switch (request.mode) {
      case "hybrid":
        return (
          await collection.query.hybrid(request.query, {
            alpha: request.alpha ?? DEFAULT_ALPHA,
            limit,
            ...(filters ? { filters } : {}),
            ...(request.queryVector ? { vector: request.queryVector } : {}),
            ...(references ? { returnReferences: references } : {}),
            returnMetadata: [...RANKED_METADATA],
          })
        ).objects;
      case "keyword":
        return (
          await collection.query.bm25(request.query, {
            limit,
            ...(filters ? { filters } : {}),
            ...(references ? { returnReferences: references } : {}),
            returnMetadata: [...RANKED_METADATA],
          })
        ).objects;
      case "vector": {
        if (!request.queryVector) {
          throw new Error("a vector search needs the query's embedding");
        }
        return (
          await collection.query.nearVector(request.queryVector, {
            limit,
            ...(filters ? { filters } : {}),
            ...(references ? { returnReferences: references } : {}),
            returnMetadata: [...RANKED_METADATA],
          })
        ).objects;
      }
      case "filterOnly":
        return (
          await collection.query.fetchObjects({
            limit,
            ...(filters ? { filters } : {}),
            ...(sort ? { sort } : {}),
            ...(references ? { returnReferences: references } : {}),
          })
        ).objects;
    }
  }
}
