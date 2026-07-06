/**
 * The chunked collection — the class a collection's chunks live in.
 *
 * Upstream's `AsyncCollectionChunker` (chunk.py 184) keeps a collection's chunks
 * in a class of their own, named after the collection they belong to, and links
 * every chunk to the object it came from. A turn then searches the chunks rather
 * than the whole document, and a chunk that answers the question is shown with
 * the document it belongs to.
 *
 * The naming is upstream's shape with this app's prefix: `ENVIRIA_CHUNKED_{name}__`.
 * The parent's name is kept as it is rather than lowercased, because two classes
 * that differ only in case are two different classes here, and folding them into
 * one name would put one collection's chunks in the other's class.
 *
 * The vocabulary lives in the domain because both ends of the feature need it and
 * neither owns it: the ingestion writes the chunks, the retrieval finds them, and
 * the deletion drops them. A name written twice is a name that will drift.
 */

import type { CollectionShape } from "@enviria/contracts";
import type { DocumentChunk } from "./document-chunks";

/** The prefix every chunk collection's name carries. */
export const CHUNKED_COLLECTION_PREFIX = "ENVIRIA_CHUNKED_";

/** The suffix every chunk collection's name carries. */
export const CHUNKED_COLLECTION_SUFFIX = "__";

/**
 * The reference a chunk carries to the object it came from.
 *
 * Upstream's name (`fullDocument`, chunk.py 165): the chunk points at its parent,
 * and the parent is what a reader is shown.
 */
export const CHUNK_REFERENCE_PROPERTY = "fullDocument";

/**
 * The reference a record carries to the chunks it was split into.
 *
 * Upstream's name (`isChunked`, chunk.py 214): the record points back at its
 * chunks, so a caller can tell a chunked record from an unchunked one and walk
 * from the record to the pieces it was cut into. The link is the other half of
 * the pair `fullDocument` makes — one says where a chunk came from, the other
 * says what a record was cut into.
 */
export const CHUNK_BACK_REFERENCE_PROPERTY = "isChunked";

/**
 * A property value a chunk can carry.
 *
 * The chunk class mirrors the collection's own properties, so a chunk carries
 * the same values a record does: text, numbers, flags and lists of them. The
 * type is spelled out here rather than borrowed from the database client,
 * because the domain must not depend on how the values are stored.
 */
export type ChunkPropertyValue = string | number | boolean | string[] | number[];

/** One chunk, ready to be written. */
export interface ChunkWrite extends DocumentChunk {
  /** The chunk's own embedding. */
  readonly vector?: readonly number[];
}

/** A record and the chunks that came from it. */
export interface ChunkedRecord {
  /** The uuid of the record the chunks came from. */
  readonly id: string;
  /** The record's own properties, copied onto every chunk. */
  readonly properties: Readonly<Record<string, ChunkPropertyValue>>;
  /** The chunks, in order. */
  readonly chunks: readonly ChunkWrite[];
}

/**
 * The property that carries the chunk's own text.
 *
 * The same property the parent's text lives in: a chunk is a piece of a record,
 * so it is written where the record's own text goes, and the parent keeps its
 * own text in its own class.
 */
export const CHUNK_TEXT_PROPERTY = "content";

/** The property that carries the chunk's position in its parent. */
export const CHUNK_INDEX_PROPERTY = "chunk_index";

/** The property that carries the chunk's span in its parent's text. */
export const CHUNK_SPANS_PROPERTY = "chunk_spans";

/** The name of the class a collection's chunks live in. */
export function chunkedCollectionName(parent: string): string {
  return `${CHUNKED_COLLECTION_PREFIX}${parent}${CHUNKED_COLLECTION_SUFFIX}`;
}

/** Whether a class name is a chunk collection's. */
export function isChunkedCollectionName(name: string): boolean {
  return name.startsWith(CHUNKED_COLLECTION_PREFIX) && name.endsWith(CHUNKED_COLLECTION_SUFFIX);
}

/**
 * The collection a chunk collection belongs to.
 *
 * `null` for a class that is not a chunk collection's — a collection that has
 * never been chunked has no parent to name.
 */
export function parentCollectionName(name: string): string | null {
  if (!isChunkedCollectionName(name)) return null;
  const parent = name.slice(
    CHUNKED_COLLECTION_PREFIX.length,
    name.length - CHUNKED_COLLECTION_SUFFIX.length,
  );
  return parent.length > 0 ? parent : null;
}

/** Where a turn's search goes, and what it found there. */
export interface RetrievalTarget {
  /** The class to search. */
  readonly collection: string;
  /** The shape of what was searched. */
  readonly shape: CollectionShape;
}

/**
 * Resolve a collection to the class a turn searches.
 *
 * A collection that has been chunked is searched through its chunks: the chunks
 * are what carry the text at the granularity a question is asked at, and a search
 * over the whole document cannot answer a question about a paragraph in the
 * middle of it. A collection that has not been chunked is searched as it is.
 */
export function resolveRetrievalTarget(parent: string, chunkedExists: boolean): RetrievalTarget {
  return chunkedExists
    ? { collection: chunkedCollectionName(parent), shape: "chunked" }
    : { collection: parent, shape: "plain" };
}
