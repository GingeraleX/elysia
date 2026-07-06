/**
 * The parent documents — the records the chunks were cut from.
 *
 * Upstream does the same thing, in `DocumentRetrieval._get_related_documents`
 * (objects.py 227): the search finds chunks, and the reader is shown the
 * documents they came from, each carrying the spans of the chunks that answered
 * from it. Two audiences, two shapes — the model is given the chunks, because a
 * chunk is the granularity a question is asked at, and the reader is given the
 * documents, because a document is what a source card points at.
 *
 * The mapping is pure: the hit already carries the record it came from, so the
 * documents are read off the hits rather than fetched again.
 */

import { CHUNK_SPANS_PROPERTY } from "./chunked-collection";
import { chunkSpanOf, chunkUuidOf, parentLinkOf } from "./chunk-hit";

/**
 * The span of one chunk in the text of the record it came from.
 *
 * The shape the reader's card is drawn with: the start and the end of the
 * chunk inside the document, and the uuid of the chunk itself.
 */
export interface ChunkSpan {
  /** Where the chunk starts in the document's text. */
  readonly start: number;
  /** Where the chunk ends in the document's text. */
  readonly end: number;
  /** The uuid of the chunk. */
  readonly uuid: string;
}

/**
 * The records the hits came from, one entry per record.
 *
 * The entries are records in this app's own shape — the properties the record
 * had, its uuid, and the spans of the chunks that answered from it — so the
 * card the reader is shown is built from them like any other record's card.
 *
 * The order is the order the records were first hit in: the best chunk of a
 * record decides where its record stands, and a record that answered twice
 * stands where its first chunk put it.
 */
export function parentDocumentsOf(
  hits: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const documents = new Map<string, Record<string, unknown>>();
  const spans = new Map<string, ChunkSpan[]>();

  for (const hit of hits) {
    const parent = parentLinkOf(hit);
    if (!parent) continue;
    if (!documents.has(parent.uuid)) {
      documents.set(parent.uuid, { ...parent.properties, _uuid: parent.uuid });
      spans.set(parent.uuid, []);
    }
    const span = chunkSpanOf(hit);
    if (!span) continue;
    spans.get(parent.uuid)?.push({ ...span, uuid: chunkUuidOf(hit) ?? "" });
  }

  return [...documents.entries()].map(([uuid, document]) => ({
    ...document,
    [CHUNK_SPANS_PROPERTY]: spans.get(uuid) ?? [],
  }));
}

/**
 * The spans a record carries, read from its own property.
 *
 * Only the spans that say where they are: a record that carries something else
 * under this name — a chunk carries the two numbers of its own span there —
 * has no spans to show.
 */
export function chunkSpansOf(record: Record<string, unknown>): ChunkSpan[] {
  const spans = record[CHUNK_SPANS_PROPERTY];
  if (!Array.isArray(spans)) return [];
  return spans.filter(isChunkSpan);
}

/** Whether a value is a span this app can draw. */
function isChunkSpan(value: unknown): value is ChunkSpan {
  if (typeof value !== "object" || value === null) return false;
  const span = value as Record<string, unknown>;
  return (
    typeof span["start"] === "number" &&
    typeof span["end"] === "number" &&
    typeof span["uuid"] === "string"
  );
}
