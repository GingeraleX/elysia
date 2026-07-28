/**
 * The prose of a fan-out answer.
 *
 * A genuine fan-out — a listing that gathers from the documents and the ERP at
 * once — shows each source in its own rendering, and nothing else: the reader
 * gets two counters and two tables and has to read them. The prose is the
 * paragraph that says what the two together amount to, written over the
 * records the branches gathered.
 *
 * It is written by the cheap model, like the record summary: it is a reading
 * of what was found, not a second answer to the question. It never lists the
 * records — they are shown in full below it — and it never counts them, since
 * each source states its own count.
 *
 * Never throws: a turn that cannot be given a prose keeps its renderings.
 */

import { recordDigest } from "../../../domain/brain/record-digest";
import type { EnvRecord } from "../../../domain/brain/environment-context";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import { languageInstruction } from "../../../domain/locales";
import type { Locale } from "@enviria/contracts/locale";
import type { TraceRecorder } from "../../../domain/trace";
import { plog } from "../../../shared/pipeline-logger";
import { callModel } from "../../llm/call-model";
import { answerText, jsonField } from "../../llm/model-answer";

/** How long the prose may take to arrive. */
const PROSE_TIMEOUT_MS = 20_000;

/**
 * What the prose writer is asked for.
 *
 * A JSON contract, not a prose instruction: some models parrot the instruction
 * back instead of following it, and a bare JSON field is far harder to echo.
 */
const FANOUT_PROSE_PROMPT = [
  "You are reading what a search gathered and writing the lead-in to it.",
  "In at most three sentences, say what was found and how the sources relate to each other.",
  "The records are listed below and are shown to the reader in full: do not list them, do not repeat their fields and do not count them — each source states its own count.",
  'Reply with a JSON object like {"prose":"..."} and nothing else.',
].join(" ");

export interface FanoutProseInput {
  /** The cheap model that writes the prose. */
  endpoint: ModelEndpoint;
  /** The records the fan-out branches gathered, from every source. */
  records: readonly EnvRecord[];
  /** The question the turn answered. */
  question: string;
  /** The language the reader reads. */
  locale: Locale;
  /** Where the prose call and the prose step are recorded. */
  recorder?: TraceRecorder;
  /** The turn's cancellation signal: a stopped turn is not written for. */
  signal?: AbortSignal;
}

export interface FanoutProseResult {
  /**
   * The prose, when there is one.
   *
   * Empty when there were no records to read, and empty when the writer would
   * not answer: the turn then shows its renderings alone, which is the turn it
   * would have been without this stage.
   */
  prose: string;
  /** Whether a model was asked. */
  called: boolean;
  /**
   * Whether the writer was asked and did not answer.
   *
   * Different from an empty prose: a writer that answered with nothing is a
   * writer that had its say, and one that never answered is a reader who has
   * to be told why the turn is thin.
   */
  failed: boolean;
}

/**
 * Write the lead-in to a fan-out answer.
 *
 * A turn with no records makes no call: there is nothing to read, and a call
 * that reads an empty digest would cost the turn a model call for a sentence
 * about nothing.
 */
export async function synthesiseFanoutProse(input: FanoutProseInput): Promise<FanoutProseResult> {
  const digest = recordDigest(input.records);
  if (!digest) return { prose: "", called: false, failed: false };
  if (input.signal?.aborted) return { prose: "", called: false, failed: false };

  const startedAt = Date.now();
  try {
    const res = await callModel({
      kind: "summarise",
      endpoint: input.endpoint,
      body: {
        model: input.endpoint.model,
        messages: [
          {
            role: "system",
            content: `${FANOUT_PROSE_PROMPT} ${languageInstruction(input.locale)}`,
          },
          // The question and the records: the prose says what these records
          // amount to for this question, which neither of the two says alone.
          { role: "user", content: `${input.question}\n\n${digest}` },
        ],
        max_tokens: 300,
        temperature: 0.2,
      },
      timeoutMs: PROSE_TIMEOUT_MS,
      recorder: input.recorder,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const prose = jsonField(answerText(res.json), "prose")?.trim() ?? "";
    input.recorder?.recordStep({
      kind: "summarise",
      model: input.endpoint.model,
      provider: input.endpoint.provider,
      duration_ms: Date.now() - startedAt,
      response_chars: prose.length,
      ...(prose ? {} : { note: "the writer returned no prose" }),
    });
    return { prose, called: true, failed: false };
  } catch (err) {
    // A writer that will not answer costs the turn its prose, not its answer:
    // the trace says the step ran and says nothing else.
    plog("FANOUT_PROSE_FAILED", { error: (err as Error).message }, "warn");
    input.recorder?.recordStep({
      kind: "summarise",
      model: input.endpoint.model,
      provider: input.endpoint.provider,
      duration_ms: Date.now() - startedAt,
      note: `the prose writer failed: ${(err as Error).message}`,
    });
    return { prose: "", called: true, failed: true };
  }
}
