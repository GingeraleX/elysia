/**
 * The query a web search runs with.
 *
 * A search engine wants keywords, not a question. Handed a whole utterance it
 * fuzzy-matches whatever it can: "cos'e' arcanode e di cosa si occupa?" came
 * back with arcade cabinets, because the words of a question are not the words
 * of a subject.
 *
 * So the question is rewritten first — into a short phrase, by the cheap model
 * — and the engine is given that. What makes a phrase usable lives here; the
 * model call lives in the application.
 */

import { isRecord } from "../../shared/json-object";

/**
 * The most words a search query may have.
 *
 * A phrase, not a sentence: past this length the answer is a question the
 * model rewrote into prose, and an engine handed prose matches on the framing
 * words ("what", "tell", "please") rather than on the subject.
 */
export const MAX_SEARCH_QUERY_WORDS = 8;

/**
 * Why the model's own query was not used.
 *
 * A fact rather than a sentence: the pipeline log carries it, and it says
 * whether the model was asked at all or answered with something unusable.
 */
export type SearchQueryFallback = "unavailable" | "unreadable";

/** What came of reading the model's answer. */
export interface SearchQueryOutcome {
  /** The query the search runs with. */
  readonly query: string;
  /** Whether the model's own query was used. */
  readonly authored: boolean;
  /** Why the model's query was not used. Absent when it was. */
  readonly fallback?: SearchQueryFallback;
}

/**
 * The query a turn searches with when the model did not write one.
 *
 * The question itself, cleaned: an engine handed a trailing question mark is
 * looking for a question, and the words of one are the words of a sentence.
 */
export function fixedSearchQuery(question: string): string {
  return cleanQuery(question) ?? "";
}

/**
 * The outcome of an answer that held no query at all.
 *
 * Named rather than inferred, because an answer that says nothing is a fact
 * about the answer and not about the search.
 */
export function unreadableSearchQuery(question: string): SearchQueryOutcome {
  return { query: fixedSearchQuery(question), authored: false, fallback: "unreadable" };
}

/**
 * Read the model's answer as a search query.
 *
 * The answer is a record that names a query: the model has to have *named* the
 * query for it to be one. An answer that carries words without naming them is
 * prose about the task, and prose handed to an engine matches on the framing
 * words rather than on the subject.
 *
 * An answer that names no query, or names a sentence rather than a phrase, is
 * not a query: the search runs with the question it has always run with, which
 * is the working search rather than a failed one.
 */
export function readSearchQuery(raw: unknown, question: string): SearchQueryOutcome {
  const candidate = candidateText(raw);
  if (candidate === null) return unreadableSearchQuery(question);

  const cleaned = cleanQuery(candidate);
  if (cleaned === null) return unreadableSearchQuery(question);
  if (wordCount(cleaned) > MAX_SEARCH_QUERY_WORDS) return unreadableSearchQuery(question);

  return { query: cleaned, authored: true };
}

/**
 * The text the answer holds, when it holds one.
 *
 * Only a record counts: the model has to have *named* the query for it to be
 * one. An answer that carries words without naming them is prose about the
 * task, and prose handed to an engine matches on the framing words rather
 * than on the subject.
 */
function candidateText(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  const value = raw.query ?? raw.search_query;
  return typeof value === "string" ? value : null;
}

/** The query, cleaned: one line of text, without the marks of a sentence. */
function cleanQuery(text: string): string | null {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed === "") return null;
  const trimmed = collapsed.replace(/[?!.。？！]+$/u, "").trim();
  return trimmed === "" ? null : trimmed;
}

/** How many words the query has. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => word.length > 0).length;
}
