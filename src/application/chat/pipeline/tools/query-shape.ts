/**
 * The authoring of a query shape — the model call, and what happens when it fails.
 *
 * The shape is a decision, not an answer: it says how the question should be
 * asked of the database, and the turn runs whatever it says. So the call is made
 * to the *cheap* model — the one that routes and titles — and a model that
 * cannot be reached must not end the turn. The search the turn has always run
 * is a working search, and a turn that answers from it is a turn that answers.
 *
 * The three ways the call can fail all end the same way, and each is named:
 *
 *   - there was no model to ask, or the model refused — *unavailable*;
 *   - the model answered with something that is not a shape — *unreadable*;
 *   - the model answered with a shape that does not fit the tenant's schema —
 *     one of the reasons the domain's reader names.
 *
 * The reader of the answer lives in the domain (`domain/retrieval/query-shape`),
 * and the prompt lives in the domain too (`domain/brain/query-shape-prompt`).
 * This module owns one thing: the call, and the degradation around it.
 */

import {
  buildQueryShapePrompt,
  type PromptCollection,
} from "../../../../domain/brain/query-shape-prompt";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import {
  fixedQueryShape,
  readQueryShape,
  type QueryShapeContext,
  type QueryShapeOutcome,
} from "../../../../domain/retrieval/query-shape";
import type { TraceRecorder } from "../../../../domain/trace";
import { callModel } from "../../../llm/call-model";
import { answerText, jsonObject } from "../../../llm/model-answer";

/** What the authoring needs to know. */
export interface ShapeAuthorInput {
  /** The model to ask. */
  readonly endpoint: ModelEndpoint;
  /** The question the turn is answering. */
  readonly question: string;
  /** The collections the turn may search, with their live property types. */
  readonly collections: readonly PromptCollection[];
  /** Where the call is recorded. Absent: the call is not recorded. */
  readonly recorder?: TraceRecorder;
  /** The turn's cancellation signal, so a stop ends the call rather than the hop. */
  readonly signal?: AbortSignal;
}

/**
 * Ask a model for the shape of this turn's search.
 *
 * Never throws: a turn always has a search to run, and the shape it runs is
 * the model's own when the model answered well and the fixed search otherwise.
 */
export async function authorQueryShape(input: ShapeAuthorInput): Promise<QueryShapeOutcome> {
  const context = shapeContext(input);
  const fixed = fixedQueryShape(context.collections, input.question);

  // Nothing to search, or nobody to ask: the turn runs the search it always ran.
  if (input.collections.length === 0 || input.endpoint.url === "") {
    return { shape: fixed, authored: false, fallback: "unavailable" };
  }

  const prompt = buildQueryShapePrompt({
    question: input.question,
    collections: input.collections,
  });

  let answer: unknown;
  try {
    const result = await callModel({
      kind: "query_shape",
      endpoint: input.endpoint,
      body: {
        model: input.endpoint.model,
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        // A shape is a few hundred tokens of JSON; the cap leaves room for a
        // long filter without letting a rambling model spend the turn's budget.
        max_tokens: 600,
        temperature: 0,
      },
      timeoutMs: 10_000,
      recorder: input.recorder,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    answer = jsonObject(answerText(result.json));
  } catch {
    // A model that refused, or a socket that died: the turn runs the search it
    // always ran. The call itself was recorded, so the refusal is visible.
    return { shape: fixed, authored: false, fallback: "unavailable" };
  }

  // An answer that holds no JSON object is not a shape — the domain's reader
  // says so, and names the reason.
  return readQueryShape(answer, context);
}

/** What the shape is read against: the tenant's live schema. */
function shapeContext(input: ShapeAuthorInput): QueryShapeContext {
  const propertyTypes: Record<string, PromptCollection["propertyTypes"]> = {};
  for (const collection of input.collections) {
    propertyTypes[collection.name] = collection.propertyTypes;
  }
  return {
    collections: input.collections.map((collection) => collection.name),
    propertyTypes,
    question: input.question,
  };
}
