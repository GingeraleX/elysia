/**
 * Summarising the model's own thinking.
 *
 * The raw chain of thought is never shown and never persisted: it can hold the
 * tenant's own documents, and it is long. What the trace keeps is a short
 * summary, written by one cheap call to the base model.
 *
 * The summary is a convenience, never a dependency. A provider that emits no
 * chain, a base model that will not answer, or a tenant that never asked for
 * thinking all leave the turn exactly as it was.
 */

import type { ModelEndpoint } from "../../domain/inference/model-registry";
import { callModel } from "../llm/call-model";
import { answerText, jsonField } from "../llm/model-answer";
import { plog } from "../../shared/pipeline-logger";
import type { ThinkingState, TraceRecorder } from "../../domain/trace";

/** How much of the chain is sent to the summariser. */
const COT_CHAIN_MAX_CHARS = 4000;

export interface CotSummaryOptions {
  /** The cheap model that writes the summary. */
  endpoint: ModelEndpoint;
  /** The chain the answering model produced. */
  chain: string;
  /** The question the model was answering, so the summary is about this turn. */
  query: string;
  /** Where the summariser's own call is recorded. */
  recorder?: TraceRecorder;
  /** The turn's cancellation signal, so a stop ends the call rather than the hop. */
  signal?: AbortSignal;
}

export interface CotSummary {
  /** What the trace says about this turn's thinking. */
  thinking: ThinkingState;
  /**
   * The summary, when there is one.
   *
   * It is bounded by the trace recorder, which owns every bound that reaches
   * the transcript — the summary is not clipped here as well, so the two
   * cannot drift apart.
   */
  summary?: string;
}

/**
 * Turn a captured chain into a summary the trace can keep.
 *
 * Three outcomes, and they are not the same thing:
 *
 * - `unavailable` — the model produced no chain, so there is nothing to
 *   summarise and no call is made. This is the normal case for a cloud
 *   provider, which does not expose its reasoning.
 * - `captured` — there was a chain but it could not be summarised. The trace
 *   says the model thought, and shows nothing: the chain itself stays on the
 *   server.
 * - `summarized` — the summary is the trace's.
 */
export async function summarizeThinking(options: CotSummaryOptions): Promise<CotSummary> {
  const chain = options.chain.trim();
  if (!chain) return { thinking: "unavailable" };

  try {
    const res = await callModel({
      kind: "summary",
      endpoint: options.endpoint,
      body: {
        model: options.endpoint.model,
        messages: [
          {
            role: "system",
            // A JSON contract, not a prose instruction: some models parrot the
            // instruction back instead of following it, and a bare JSON field
            // is far harder to echo.
            content:
              'Summarise these reasoning notes in at most 200 words. Reply with a JSON object like {"summary":"..."} and nothing else.',
          },
          {
            role: "user",
            content: `Question: ${options.query}\n\nReasoning notes:\n${chain.slice(
              0,
              COT_CHAIN_MAX_CHARS,
            )}`,
          },
        ],
        max_tokens: 200,
        temperature: 0.1,
      },
      timeoutMs: 20_000,
      recorder: options.recorder,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const summary = jsonField(answerText(res.json), "summary")?.trim() ?? "";
    if (!summary) return { thinking: "captured" };
    return { thinking: "summarized", summary };
  } catch (err) {
    // A summariser that will not answer costs the turn its summary, not its
    // answer: the trace records that thinking happened and nothing more.
    plog("COT_SUMMARY_FAILED", { error: (err as Error).message }, "warn");
    return { thinking: "captured" };
  }
}
