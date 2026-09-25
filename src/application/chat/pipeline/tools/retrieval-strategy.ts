/**
 * The authoring of a retrieval strategy — the model call, and what happens when
 * it fails.
 *
 * The strategy is a decision, not an answer: it says what kind of thing the
 * turn is looking for, and the retrieval that follows is a different one for
 * each kind. So the call is made to the *cheap* model — the one that routes and
 * titles — and a model that cannot be reached must not end the turn. The
 * document retrieval is a working retrieval, and a turn that runs it is a turn
 * that answers.
 *
 * The three ways the call can fail all end the same way, and each is named:
 *
 *   - there was no model to ask, or the model refused — *unavailable*;
 *   - the model answered with something that is not a strategy — *unreadable*;
 *   - the model named a strategy this app does not have, or one the tenant's
 *     data cannot support — the domain's reader names those.
 *
 * The reader of the answer lives in the domain (`domain/retrieval/retrieval-
 * strategy`), and the prompt lives in the domain too (`domain/brain/
 * retrieval-strategy-prompt`). This module owns one thing: the call, and the
 * degradation around it.
 */

import {
  buildRetrievalStrategyPrompt,
  type PromptCollection,
} from "../../../../domain/brain/retrieval-strategy-prompt";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import {
  DEFAULT_STRATEGY,
  readRetrievalStrategy,
  type RetrievalStrategy,
  type RetrievalStrategyOutcome,
} from "../../../../domain/retrieval/retrieval-strategy";
import type { TraceRecorder } from "../../../../domain/trace";
import { callModel } from "../../../llm/call-model";
import { answerText, jsonObject } from "../../../llm/model-answer";

/** What the authoring needs to know. */
export interface RetrievalStrategyAuthorInput {
  /** The model to ask. */
  readonly endpoint: ModelEndpoint;
  /** The question the turn is answering. */
  readonly question: string;
  /** The strategies the tenant's data supports. */
  readonly strategies: readonly RetrievalStrategy[];
  /** The collections the turn may retrieve from, with their live property types. */
  readonly collections: readonly PromptCollection[];
  /** Where the call is recorded. Absent: the call is not recorded. */
  readonly recorder?: TraceRecorder;
  /** The turn's cancellation signal, so a stop ends the call rather than the hop. */
  readonly signal?: AbortSignal;
}

/**
 * Ask a model what kind of thing this turn should retrieve.
 *
 * Never throws: a turn always has a retrieval to run, and the retrieval it runs
 * is the model's own when the model answered well and the document retrieval
 * otherwise.
 */
export async function authorRetrievalStrategy(
  input: RetrievalStrategyAuthorInput,
): Promise<RetrievalStrategyOutcome> {
  // Nothing to retrieve, or nobody to ask: the turn retrieves documents.
  if (input.strategies.length === 0 || input.endpoint.url === "") {
    return { strategy: DEFAULT_STRATEGY, authored: false, fallback: "unavailable" };
  }

  const prompt = buildRetrievalStrategyPrompt({
    question: input.question,
    strategies: input.strategies,
    collections: input.collections,
  });

  let answer: unknown;
  try {
    const result = await callModel({
      kind: "retrieval_strategy",
      endpoint: input.endpoint,
      body: {
        model: input.endpoint.model,
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        // A strategy is one word; the cap leaves room for a chatty model
        // without letting it spend the turn's budget.
        max_tokens: 100,
        temperature: 0,
      },
      timeoutMs: 10_000,
      recorder: input.recorder,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    answer = jsonObject(answerText(result.json));
  } catch {
    // A model that refused, or a socket that died: the turn retrieves
    // documents. The call itself was recorded, so the refusal is visible.
    return { strategy: DEFAULT_STRATEGY, authored: false, fallback: "unavailable" };
  }

  // An answer that holds no JSON object is not a strategy — the domain's
  // reader says so, and names the reason.
  return readRetrievalStrategy(answer, { available: input.strategies });
}
