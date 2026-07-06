/**
 * The chunk hit — the chunk that answered, and the record it came from.
 *
 * A search over a chunked collection finds a chunk, not a document. The chunk
 * is the part that answers the question — the paragraph, the page, the row —
 * and the record behind it is the document a reader is shown and the thing a
 * source card points at.
 *
 * The link between the two travels with the hit: the search asks the server for
 * the chunk's references and the record comes back on the hit itself. This
 * module reads that link, and reads nothing else: the chunk's own text, its
 * position and its span are already on the hit, because they are the chunk's
 * own properties.
 */

import { CHUNK_REFERENCE_PROPERTY, CHUNK_SPANS_PROPERTY } from "./chunked-collection";

/**
 * The key a hit's references travel under.
 *
 * Named once, here, because the search writes it and this module reads it: a
 * key written twice is a key that will drift, and a drifted key is a chunk
 * that cannot find its own record.
 */
export const HIT_REFERENCES_KEY = "_references";

/**
 * The key a hit's own uuid travels under.
 *
 * Named for the same reason as the references: the search writes it and this
 * module reads it.
 */
export const HIT_UUID_KEY = "_uuid";

/**
 * The record a chunk was cut from.
 *
 * The uuid is the record's own; the properties are the record's own too, which
 * is why the card the reader is shown can be built from the hit alone — the
 * server brings the record back with the link, so no second question has to be
 * asked of the database.
 */
export interface ParentLink {
  /** The uuid of the record. */
  readonly uuid: string;
  /** The record's own properties. */
  readonly properties: Readonly<Record<string, unknown>>;
}

/**
 * The uuid of the record a chunk came from.
 *
 * `null` for a hit that carries no link — a record from a collection that was
 * never chunked is its own record, and a hit whose link points at nothing has
 * nothing to point at.
 */
export function parentUuidOf(hit: Record<string, unknown>): string | null {
  return parentLinkOf(hit)?.uuid ?? null;
}

/**
 * The record a chunk came from, with its own properties.
 *
 * `null` for a hit that carries no link, for a link that points at nothing, and
 * for a link whose record has no uuid of its own.
 */
export function parentLinkOf(hit: Record<string, unknown>): ParentLink | null {
  const references = hit[HIT_REFERENCES_KEY];
  if (!isRecord(references)) return null;
  const link = references[CHUNK_REFERENCE_PROPERTY];
  if (!isRecord(link)) return null;
  const objects = link["objects"];
  if (!Array.isArray(objects)) return null;
  const parent = objects[0];
  if (!isRecord(parent)) return null;
  const uuid = parent["uuid"];
  if (typeof uuid !== "string" || uuid.length === 0) return null;
  const properties = parent["properties"];
  return { uuid, properties: isRecord(properties) ? properties : {} };
}

/**
 * The span of the chunk in the text of the record it came from.
 *
 * `null` for a chunk that does not say where it sits — a chunk written without
 * its span is still a chunk, it just cannot say which part of the record it
 * is.
 */
export function chunkSpanOf(hit: Record<string, unknown>): { start: number; end: number } | null {
  const spans = hit[CHUNK_SPANS_PROPERTY];
  if (!Array.isArray(spans)) return null;
  const start = spans[0];
  const end = spans[1];
  if (typeof start !== "number" || typeof end !== "number") return null;
  return { start, end };
}

/**
 * The uuid of the chunk itself.
 *
 * `null` for a hit that does not say what it is.
 */
export function chunkUuidOf(hit: Record<string, unknown>): string | null {
  const uuid = hit[HIT_UUID_KEY];
  return typeof uuid === "string" && uuid.length > 0 ? uuid : null;
}

/** Whether a value is an object this module can read a key from. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
