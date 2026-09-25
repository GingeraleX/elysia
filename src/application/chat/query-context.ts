/**
 * Follow-up aware retrieval.
 *
 * A follow-up like "create a spreadsheet of the differences" contains no domain
 * nouns: retrieving with it alone returns unrelated rows, and the answer model
 * then reports that the knowledge base does not cover the topic — even though
 * the previous turn had already retrieved exactly those documents. When the
 * request refers back to earlier content, the previous question is folded into
 * the retrieval text so the search keeps the subject.
 *
 * "Refers back" is decided by the same classifier the answer model's history
 * gate uses, in the locale of the turn. The two used to be separate regexes, one
 * English-only and one partly Italian, so a question could be a follow-up for
 * one gate and brand new for the other.
 */

import type { Locale } from "@enviria/contracts/locale";
import { classifyFollowUp } from "../../domain/conversation/follow-up";
import { vocabularyFor } from "../../domain/conversation/vocabulary";

/**
 * Retrieval text for this turn: the query itself, or — for a follow-up — the
 * previous question followed by the request.
 */
export function retrievalQuery(
  query: string,
  previousUserQuery: string | undefined,
  locale: Locale,
): string {
  const current = (query ?? "").trim();
  const previous = (previousUserQuery ?? "").trim();
  if (!current || !previous) return current;
  if (classifyFollowUp(current, vocabularyFor(locale)) === "fresh") return current;
  // The previous question supplies the subject; the current one supplies the
  // operation ("create a sheet", "and the others?").
  return `${previous}\n${current}`;
}
