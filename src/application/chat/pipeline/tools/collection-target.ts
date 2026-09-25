/**
 * The class a turn searches — the collection, resolved.
 *
 * A collection that has been chunked is searched through its chunks: a chunk is
 * the granularity a question is asked at, and a search over the whole document
 * cannot answer a question about a paragraph in the middle of it. A collection
 * that has not been chunked is searched as it is.
 *
 * The resolution is asked of the data layer — only the database knows whether
 * the chunk class is there — and the decision is the domain's: which class a
 * collection is searched through, and under which name.
 *
 * The resolution never fails the turn. A collection whose chunk class cannot be
 * asked about is searched as it is: the records are still there, and a turn
 * that cannot see the chunks is a turn that reads whole documents rather than a
 * turn that answers nothing.
 */

import type { CollectionShape } from "@enviria/contracts";
import { resolveRetrievalTarget } from "../../../../domain/retrieval/chunked-collection";
import { plog } from "../../../../shared/pipeline-logger";

/** What the resolution needs to know about a collection. */
export interface ChunkedCollectionProbe {
  /** Whether the collection has been chunked. */
  isChunkedCollection(collection: string): Promise<boolean>;
}

/** One collection, resolved to the class a turn searches. */
export interface CollectionTarget {
  /** The collection, under the name the reader knows it by. */
  readonly collection: string;
  /** The class to search: the collection itself, or the class its chunks live in. */
  readonly target: string;
  /** The shape the collection is searched in. */
  readonly shape: CollectionShape;
}

/**
 * Resolve each collection to the class a turn searches.
 *
 * The order is the order the collections were named in: the collections are
 * searched in that order, and the reader is shown them in that order.
 */
export async function resolveCollectionTargets(
  probe: ChunkedCollectionProbe,
  collections: readonly string[],
): Promise<CollectionTarget[]> {
  const targets: CollectionTarget[] = [];
  for (const collection of collections) {
    const resolved = resolveRetrievalTarget(collection, await isChunked(probe, collection));
    targets.push({ collection, target: resolved.collection, shape: resolved.shape });
  }
  return targets;
}

/**
 * Whether the collection has been chunked.
 *
 * A question the database cannot answer is answered "no": the collection is
 * then searched as it is, which is a search that runs.
 */
async function isChunked(probe: ChunkedCollectionProbe, collection: string): Promise<boolean> {
  try {
    return await probe.isChunkedCollection(collection);
  } catch (error) {
    plog(
      "QUERY_CHUNK_RESOLUTION_SKIPPED",
      { collection, error: error instanceof Error ? error.message : String(error) },
      "warn",
    );
    return false;
  }
}
