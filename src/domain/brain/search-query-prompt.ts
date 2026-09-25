/**
 * The prompt that asks a model for the query a web search runs with.
 *
 * The engine is given keywords, so the model is asked for the words that carry
 * the meaning — and told what to drop, because a model asked to "summarise"
 * a question tends to answer with a sentence and an engine handed a sentence
 * matches on the framing words rather than on the subject.
 *
 * The prompt says nothing about how the answer is read. The reader of the
 * answer lives in `domain/web/search-query.ts`, and the two agree on one
 * field.
 */

export interface SearchQueryPromptInput {
  /** The question the turn is answering. */
  readonly question: string;
}

/**
 * The prompt, in the two halves a chat completion wants.
 *
 * The question goes in the user half: it is about this question, and the
 * system half is the same for every question.
 */
export function buildSearchQueryPrompt(input: SearchQueryPromptInput): {
  system: string;
  user: string;
} {
  return { system: SEARCH_QUERY_SYSTEM_PROMPT, user: `Question: ${input.question}` };
}

/**
 * What an answer looks like, and the rules that make it usable.
 *
 * The rules are in the prompt because they are about the answer: a model that
 * keeps the question's framing types the sentence again, and a model that
 * drops the names has nothing left for the engine to match on.
 */
const SEARCH_QUERY_SYSTEM_PROMPT = `You turn a user's question into a query for a web search engine.

Answer with ONE JSON object and nothing else. No prose, no explanation, no code fence:

{ "query": "<the search query>" }

Rules:
- The query is what a person would type into a search box: the words that carry the meaning, and as few of them as possible.
- Keep names, organisations, places, numbers and dates. They are what the engine matches on.
- Drop the words that only ask the question: question words, pronouns, and the words that say how the question was asked ("can you tell me", "what is", "please").
- Keep the language of the question.
- Keep it to at most 8 words. It is a phrase, not a sentence, and it carries no question mark.
- If the question names a company, a product or a document, that name is the query.`;
