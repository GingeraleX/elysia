/**
 * Reading a value as text.
 *
 * A record field may hold a string, a number, or nothing at all. The places
 * that show a record — the document card, the turn trace, the text a
 * re-ranker scores — all have to answer the same question ("what does this
 * field say?"), and they must answer it the same way, so the rule lives here
 * rather than in each of them.
 */

/**
 * The value as text.
 *
 * Numbers are rendered, because a price or a count is meaningful. Everything
 * else — objects, arrays, booleans, nothing — is empty: a field the reader
 * cannot read is better shown as absent than as `NaN` or `[object Object]`.
 */
export function asText(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}
