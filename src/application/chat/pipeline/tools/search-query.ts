/**
 * The authoring of a search query — the model call, and what happens when it fails.
 *
 * The query is a decision about how to ask the engine, not an answer, so it is
 * asked of the *cheap* model — the one that routes and shapes searches — and a
 * model that cannot be reached must not end the turn: the question the turn has
 * always searched with is a working search, and a turn that answers from it is
 * a turn that answers.
 *
 * This module owns one thing: the call, and the degradation around it. The
 * rules that make a query usable live in `domain/web/search-query.ts`, and the
 * prompt lives in `domain/brain/search-query-prompt.ts`.
 */

import { buildSearchQueryPrompt } from "../../../../domain/brain/search-query-prompt";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import {
  fixedSearchQuery,
  readSearchQuery,
  unreadableSearchQuery,
  type SearchQueryOutcome,
} from "../../../../domain/web/search-query";
import type { TraceRecorder } from "../../../../domain/trace";
import { callModel } from "../../../llm/call-model";
import { answerText, jsonField, jsonObject } from "../../../llm/model-answer";

/** What the authoring needs to know. */
export interface SearchQueryAuthorInput {
  /** The model to ask. */
  readonly endpoint: ModelEndpoint;
  /** The question the turn is answering. */
  readonly question: string;
  /** Where the call is recorded. Absent: the call is not recorded. */
  readonly recorder?: TraceRecorder;
  /** The turn's cancellation signal, so a stop ends the call rather than the hop. */
  readonly signal?: AbortSignal;
}

/**
 * Ask a model for the query this turn's search runs with.
 *
 * Never throws: a turn always has a search to run, and the query it runs is
 * the model's own when the model answered well and the question otherwise.
 */
export async function authorSearchQuery(
  input: SearchQueryAuthorInput,
): Promise<SearchQueryOutcome> {
  const fallback = (): SearchQueryOutcome => ({
    query: fixedSearchQuery(input.question),
    authored: false,
    fallback: "unavailable",
  });

  // Nobody to ask: the search runs with the question it has always run with.
  if (input.endpoint.url === "") return fallback();

  const prompt = buildSearchQueryPrompt({ question: input.question });

  let answer: string;
  try {
    const result = await callModel({
      kind: "search_query",
      endpoint: input.endpoint,
      body: {
        model: input.endpoint.model,
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        // A keyword phrase is a handful of tokens; the cap leaves no room for
        // a rambling model to spend the turn's budget on it.
        max_tokens: 64,
        temperature: 0,
      },
      timeoutMs: 10_000,
      recorder: input.recorder,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    answer = answerText(result.json);
  } catch {
    // A model that refused, or a socket that died: the search runs with the
    // question it has always run with. The call itself was recorded, so the
    // refusal is visible.
    return fallback();
  }

  // The query has to be *named* by the answer: the field of the object the
  // prompt asked for, or the field written without the envelope. An answer
  // that names none is prose about the task, and the search runs with the
  // question it has always run with.
  const field = jsonField(answer, "query");
  if (field !== null) return readSearchQuery({ query: field }, input.question);
  const object = jsonObject(answer);
  if (object !== null) return readSearchQuery(object, input.question);
  return unreadableSearchQuery(input.question);
}
