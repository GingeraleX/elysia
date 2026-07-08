/**
 * The reflection: one cheap look back at the answer before it is filed.
 *
 * A conversation answers questions one at a time, and each answer is written
 * without reading the ones before it. That is usually right — a fresh question
 * deserves a fresh answer — but it is also how an answer ends up contradicting
 * something the same conversation established twenty turns earlier.
 *
 * The reflection is that look back. The cheap model reads the answer together
 * with the conversation's earlier turns and returns a verdict: does the answer
 * hold up, should it have been written differently, or does it claim more than
 * the material supports?
 *
 * Two rules hold it in place:
 *
 *   - it never replaces the answer. The reader saw one answer streamed, and
 *     that answer is the one that was filed. A better one is offered beside
 *     it, for the reader to take or leave;
 *   - it is optional. It costs one model call per turn, so the tenant turns it
 *     on, and a reflection that fails costs the turn its reflection and
 *     nothing else.
 */

import type { ReflectVerdict } from "@enviria/contracts";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import type { TraceRecorder } from "../../../domain/trace";
import { callModel } from "../../llm/call-model";
import { answerText, jsonField, jsonObject } from "../../llm/model-answer";
import { plog } from "../../../shared/pipeline-logger";
import type { PriorTurn } from "../../../domain/conversation/prior-turn";

/** The verdicts a reflection may return. */
export const REFLECT_VERDICTS: readonly ReflectVerdict[] = ["ok", "revise", "unsupported"];

/** How much of the answer is shown to the reflection. */
const ANSWER_MAX_CHARS = 3000;
/** How much of an earlier answer is shown to the reflection. */
const PRIOR_ANSWER_MAX_CHARS = 600;
/** How much of an earlier question is shown to the reflection. */
const PRIOR_QUERY_MAX_CHARS = 200;

/** What the reflection concluded. */
export interface Reflection {
  /** What it thought of the answer. */
  verdict: ReflectVerdict;
  /** What it objected to. */
  issues: string[];
  /** A better answer, when the verdict is `revise`. */
  revised_answer?: string;
}

export interface ReflectStageInput {
  /** The cheap model that judges. */
  endpoint: ModelEndpoint;
  /** The question this turn answered. */
  query: string;
  /** The answer this turn streamed. */
  answer: string;
  /** The documents this turn retrieved, by title. */
  sources: readonly string[];
  /** The earlier turns the reflection is allowed to read. */
  priorTurns: readonly PriorTurn[];
  /** Where the call and the step are recorded. */
  recorder?: TraceRecorder;
  /**
   * The turn's cancellation signal.
   *
   * The reflection runs after the answer, so a reader who stopped the turn has
   * already got what they are going to get: judging it would spend another
   * model call on a turn they withdrew.
   */
  signal?: AbortSignal;
}

/**
 * Read the reflection out of the model's answer.
 *
 * The model is asked for JSON and usually gives it, but it may wrap it in
 * prose or fence it. A verdict that is not one of the three is not a verdict:
 * the reflection is then nothing, rather than a guess about what the model
 * meant.
 */
export function parseReflection(raw: string): Reflection | null {
  const object = jsonObject(raw);
  const verdictText =
    typeof object?.verdict === "string" ? object.verdict : jsonField(raw, "verdict");
  const verdict = REFLECT_VERDICTS.find((known) => known === verdictText?.trim().toLowerCase());
  if (!verdict) return null;

  const issues = Array.isArray(object?.issues)
    ? object.issues.filter((issue): issue is string => typeof issue === "string")
    : [];

  const revised =
    typeof object?.revised_answer === "string"
      ? object.revised_answer.trim()
      : (jsonField(raw, "revised_answer") ?? "").trim();

  return {
    verdict,
    issues,
    ...(revised ? { revised_answer: revised } : {}),
  };
}

/**
 * The prompt the reflection reads.
 *
 * The earlier turns are given as a transcript, oldest first, each with the
 * documents it rested on — the documents are what say whether two answers
 * contradict each other.
 */
function reflectionPrompt(input: ReflectStageInput): string {
  const history = input.priorTurns
    .map((turn, index) => {
      const question = turn.query.slice(0, PRIOR_QUERY_MAX_CHARS);
      const answer = turn.answer.slice(0, PRIOR_ANSWER_MAX_CHARS);
      const sources = turn.sources.slice(0, 5).join(", ");
      return [
        `Turn ${index + 1}`,
        `Question: ${question}`,
        `Answer: ${answer}`,
        sources ? `Documents: ${sources}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

  const sources = input.sources.slice(0, 10).join(", ");

  return [
    `Current question: ${input.query.slice(0, PRIOR_QUERY_MAX_CHARS)}`,
    `Current answer: ${input.answer.slice(0, ANSWER_MAX_CHARS)}`,
    sources ? `Documents used: ${sources}` : "",
    history ? `Earlier turns:\n${history}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Judge the answer against the conversation's earlier turns.
 *
 * Returns nothing when there is nothing to judge against — a first turn has
 * no earlier turns, so the call is not made at all — and nothing when the
 * model did not answer in the agreed shape. It never throws: a reflection that
 * fails is a turn without a reflection.
 */
export async function runReflection(input: ReflectStageInput): Promise<Reflection | null> {
  if (input.priorTurns.length === 0) return null;
  if (input.signal?.aborted) return null;

  const startedAt = Date.now();
  let raw: string;
  try {
    const res = await callModel({
      kind: "reflect",
      endpoint: input.endpoint,
      body: {
        model: input.endpoint.model,
        messages: [
          {
            role: "system",
            // A JSON contract, not a prose instruction: a model that is asked
            // for a judgement in words will write an essay, and the reader
            // wants the verdict.
            content:
              'Judge whether the current answer is consistent with the earlier turns and supported by the documents it used. Reply with a JSON object like {"verdict":"ok","issues":[],"revised_answer":""} and nothing else. Use "ok" when the answer stands, "revise" when a better answer is needed, and "unsupported" when the answer claims more than the documents support.',
          },
          { role: "user", content: reflectionPrompt(input) },
        ],
        max_tokens: 300,
        temperature: 0.1,
      },
      timeoutMs: 20_000,
      recorder: input.recorder,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    raw = answerText(res.json);
  } catch (err) {
    // A reflection that will not answer costs the turn its reflection, not its
    // answer.
    plog("REFLECTION_FAILED", { error: (err as Error).message }, "warn");
    return null;
  }

  const reflection = parseReflection(raw);
  // No usable verdict means no reflection: the trace says nothing rather than
  // claiming the answer was fine.
  if (!reflection) return null;

  input.recorder?.recordStep({
    kind: "reflect",
    model: input.endpoint.model,
    provider: input.endpoint.provider,
    duration_ms: Date.now() - startedAt,
    verdict: reflection.verdict,
    ...(reflection.issues.length > 0 ? { issues: reflection.issues } : {}),
    ...(reflection.revised_answer ? { revised_answer: reflection.revised_answer } : {}),
  });

  return reflection;
}
