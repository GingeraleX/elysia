/**
 * The summary of the records the walk retrieved.
 *
 * Upstream hangs a `SummariseItems` node off the query node: the documents the
 * query brought back are summarised, and the summary is what the answer reads.
 * Enviria had no such step — the answer read the documents themselves — so the
 * summary was neither a step of the trace nor something a preset could turn
 * off.
 *
 * Two things it is not:
 *
 *  - it is not made of the question. The summariser is handed the records and
 *    nothing else, so what it writes is about the documents and not about what
 *    the reader asked;
 *  - it is not a replacement for the records. The summary is added to the
 *    prompt; the documents are still there, so the answer can still cite them.
 *
 * The summary is written by the cheap model — the one that routes and titles —
 * because it is a reading of the documents rather than an answer.
 *
 * Never throws: a summariser that will not answer costs the turn its summary,
 * not its answer.
 */

import type { EnvRecord } from "../../../domain/brain/environment-context";
import { recordDigest } from "../../../domain/brain/record-digest";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import type { TraceRecorder } from "../../../domain/trace";
import { plog } from "../../../shared/pipeline-logger";
import { callModel } from "../../llm/call-model";
import { answerText, jsonField } from "../../llm/model-answer";

/** How long the summariser may take. */
const SUMMARISE_TIMEOUT_MS = 20_000;

/**
 * What the summariser is asked for.
 *
 * A JSON contract, not a prose instruction: some models parrot the instruction
 * back instead of following it, and a bare JSON field is far harder to echo.
 */
const SUMMARISE_PROMPT =
  'Summarise the retrieved documents in at most 150 words. Reply with a JSON object like {"summary":"..."} and nothing else.';

export interface SummariseStageInput {
  /** The cheap model that writes the summary. */
  endpoint: ModelEndpoint;
  /** The records the walk retrieved. */
  records: readonly EnvRecord[];
  /** Where the summarise call and the summarise step are recorded. */
  recorder?: TraceRecorder;
  /** The turn's cancellation signal: a stopped turn is not summarised for. */
  signal?: AbortSignal;
}

export interface SummariseStageResult {
  /**
   * The summary, when there is one.
   *
   * Empty when there were no records to summarise, and empty when the
   * summariser would not answer: the turn then reads the records alone, which
   * is the turn it would have been without this stage.
   */
  summary: string;
  /** Whether a model was asked. */
  called: boolean;
}

/**
 * Summarise the records the walk retrieved.
 *
 * A turn with no records makes no call: there is nothing to summarise, and a
 * call that reads an empty digest would cost the turn a model call for a
 * sentence about nothing.
 */
export async function summariseRecords(input: SummariseStageInput): Promise<SummariseStageResult> {
  const digest = recordDigest(input.records);
  if (!digest) return { summary: "", called: false };
  if (input.signal?.aborted) return { summary: "", called: false };

  const startedAt = Date.now();
  try {
    const res = await callModel({
      kind: "summarise",
      endpoint: input.endpoint,
      body: {
        model: input.endpoint.model,
        messages: [
          { role: "system", content: SUMMARISE_PROMPT },
          // The records, and nothing else: the question is not part of what the
          // summariser reads, so the summary cannot be an answer to it.
          { role: "user", content: digest },
        ],
        max_tokens: 300,
        temperature: 0.1,
      },
      timeoutMs: SUMMARISE_TIMEOUT_MS,
      recorder: input.recorder,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const summary = jsonField(answerText(res.json), "summary")?.trim() ?? "";
    input.recorder?.recordStep({
      kind: "summarise",
      model: input.endpoint.model,
      provider: input.endpoint.provider,
      duration_ms: Date.now() - startedAt,
      response_chars: summary.length,
      ...(summary ? {} : { note: "the summariser returned no summary" }),
    });
    return { summary, called: true };
  } catch (err) {
    // A summariser that will not answer costs the turn its summary, not its
    // answer: the trace says the step ran and says nothing else.
    plog("SUMMARISE_FAILED", { error: (err as Error).message }, "warn");
    input.recorder?.recordStep({
      kind: "summarise",
      model: input.endpoint.model,
      provider: input.endpoint.provider,
      duration_ms: Date.now() - startedAt,
      note: `the summariser failed: ${(err as Error).message}`,
    });
    return { summary: "", called: true };
  }
}
