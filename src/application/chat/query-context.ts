/**
 * Follow-up aware retrieval.
 *
 * A follow-up like "create a spreadsheet of the differences" contains no domain
 * nouns: retrieving with it alone returns unrelated rows, and the answer model
 * then reports that the knowledge base does not cover the topic — even though
 * the previous turn had already retrieved exactly those documents. When the
 * request refers back to earlier content, the previous question is folded into
 * the retrieval text so the search keeps the subject.
 */

/** Wording that points back at what was already discussed. */
export const FOLLOW_UP_REFERENCE =
  /\b(the others?|the other|these|those|them|such|both|the differences?|differences? between|compared?|vs|confronto|gli altri|le altre|l'altro|questi|quelli|quelle|le differenze?|differenze? tra)\b/i;

/**
 * Retrieval text for this turn: the query itself, or — for a follow-up — the
 * previous question followed by the request.
 */
export function retrievalQuery(query: string, previousUserQuery?: string): string {
  const current = (query ?? "").trim();
  const previous = (previousUserQuery ?? "").trim();
  if (!current || !previous) return current;
  if (!FOLLOW_UP_REFERENCE.test(current)) return current;
  // The previous question supplies the subject; the current one supplies the
  // operation ("create a sheet", "and the others?").
  return `${previous}\n${current}`;
}
