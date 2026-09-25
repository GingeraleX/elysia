/**
 * What a question asks of the conversation so far.
 *
 * The pipeline used to decide this with two unrelated regexes — one English-only
 * gate on the answer model's history, one partly Italian gate on the retrieval
 * query — so "impaginali come 3 prodotti" matched neither and the turn was
 * treated as a brand new search for "products". One classifier, fed the
 * vocabulary of the locale the turn is actually in, replaces both.
 */

/** The four things a question can be. */
export type FollowUpClass = "recall" | "transform" | "extend" | "fresh";

/**
 * The markers of one language.
 *
 * Patterns rather than word lists because several languages attach the
 * reference to the verb (Italian `impaginali`, Spanish `muéstralos`) or write it
 * without spaces at all (Japanese, Chinese).
 */
export interface FollowUpVocabulary {
  /** Points back at something already said: pronouns, clitics, "you said". */
  reference: RegExp;
  /** Asks for content to be presented differently: "show", "format", "impagina". */
  transform: RegExp;
  /** Asks for more on the same subject: "and…", "also", "what about…". */
  extend: RegExp;
}

/**
 * Classify a question against one language's markers.
 *
 * A presentation verb on its own is not a transform: "elenca i pacchetti" and
 * "make a table of the contracts" are ordinary retrieval requests that happen to
 * want a particular shape. The verb only re-presents something when the question
 * also points back at it.
 */
export function classifyFollowUp(query: string, vocabulary: FollowUpVocabulary): FollowUpClass {
  const text = query.trim();
  if (!text) return "fresh";

  const refersBack = vocabulary.reference.test(text);
  if (refersBack && vocabulary.transform.test(text)) return "transform";
  if (vocabulary.extend.test(text)) return "extend";
  if (refersBack) return "recall";
  return "fresh";
}
