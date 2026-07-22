/**
 * The persisted turn: the unit a conversation transcript is made of.
 *
 * Two directions meet here, and they disagree on purpose:
 *
 *  - **writing.** A turn is written from whatever the caller holds — the chat
 *    pipeline appends the question and the answer it just produced, the REST
 *    route posts back a transcript the client had in its hands. That side has to
 *    accept a payload it did not build, so it stays open.
 *  - **reading.** A turn comes back from a text property holding JSON. It is
 *    parsed, then read through coercions that answer "undefined" rather than
 *    trusting the wire.
 *
 * The shape is owned here, in one module, because two readers used to carry
 * their own copy of the same mapping — and the copy in the service had drifted
 * into a second parse path for the same data. Nothing here touches a client:
 * these are the pure edges of the repository, and that is why they can be
 * tested without Weaviate.
 */

import { asNumber, asRow, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";

/**
 * One turn of a stored conversation transcript.
 *
 * Every field is optional: a turn written by an older build carries only some
 * of them, and a reader must not mistake a missing field for an empty one. The
 * index signature keeps the fields this build does not name — a turn field a
 * reader has never heard of has to survive the round trip rather than be
 * narrowed away by the interface.
 */
export interface Turn {
  query_id?: string;
  role?: string;
  type?: string;
  content?: string;
  text?: string;
  timestamp?: string;
  duration_ms?: number;
  base_model?: string;
  complex_model?: string;
  tool?: string;
  reasoning?: string;
  collections?: unknown;
  [key: string]: unknown;
}

/**
 * The typed fields of a stored turn.
 *
 * The row is spread first and the checked fields are written over it, so a turn
 * field this interface does not name survives the round trip instead of being
 * narrowed away by the interface.
 */
export function toTurnFields(row: GraphQLRow): Turn {
  return {
    query_id: asString(row, "query_id"),
    role: asString(row, "role"),
    type: asString(row, "type"),
    content: asString(row, "content"),
    text: asString(row, "text"),
    timestamp: asString(row, "timestamp"),
    duration_ms: asNumber(row, "duration_ms"),
    base_model: asString(row, "base_model"),
    complex_model: asString(row, "complex_model"),
    tool: asString(row, "tool"),
    reasoning: asString(row, "reasoning"),
    collections: row["collections"],
  };
}

/**
 * The transcript round-trip.
 *
 * `tree_data` is a text property holding JSON, so what comes back is a string
 * that has to be parsed before it is a list of turns. A payload that is not a
 * list of rows reads as an empty transcript rather than as an error: a row the
 * backend cannot read is a row the reader has no business guessing at.
 */
export function parseTurns(raw: unknown): Turn[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(asRow).map((row) => ({ ...row, ...toTurnFields(row) }));
}
