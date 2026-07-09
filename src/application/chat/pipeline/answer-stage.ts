import type { AgentDecision } from "../../agents/agent-service";
import type { EnvRecord } from "../../../domain/brain/environment-context";
import { buildConversationMessages } from "./conversation-messages";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import { getMaxOutputTokens } from "../../../domain/inference/model-registry";
import { describeEndpointFailure } from "../../../domain/inference/endpoint-failure";
import { plog } from "../../../shared/pipeline-logger";
import type { Messages } from "../../../domain/locales/types";
import type { Locale } from "@enviria/contracts/locale";
import type { FrameSender } from "./frame-sender";
import { callModel, ModelCallError } from "../../llm/call-model";
import { TurnStopped } from "../turn-stop";
import type { ThinkingState, TraceRecorder } from "../../../domain/trace";
import { summarizeThinking } from "../../trace/cot-summary";
import type { ToolFailure } from "@enviria/contracts";
import { distinctFailures, failureSentence } from "./tool-failure";

export interface AnswerStageInput {
  emit: FrameSender;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  systemMessage: string;
  conversationHistory: Array<{ role?: string; content?: string }>;
  /** The language the turn is in — decides which follow-up markers are read. */
  locale: Locale;
  decision: AgentDecision;
  complexEndpoint: ModelEndpoint;
  /**
   * The cheap model, used only to summarise the model's own thinking. Absent
   * when the tenant did not ask for thinking: there is then no chain to
   * summarise and no call to make.
   */
  baseEndpoint?: ModelEndpoint;
  /**
   * Whether this tenant wants the model's own thinking captured.
   *
   * Off by default: it costs tokens and latency, and the raw chain can hold
   * the tenant's documents. When it is off the request body is byte-identical
   * to a turn without the feature.
   */
  useReasoning?: boolean;
  messages: Messages;
  /** Records retrieved for this turn, used for the context log and budget. */
  envRecords: EnvRecord[];
  /**
   * How much each section of the prompt took, recorded on the answer step so
   * the trace can show the prompt's anatomy instead of one opaque blob.
   */
  promptSections?: { name: string; chars: number }[];
  /**
   * How long a stream may stall between chunks before it is aborted. Tests set
   * it low to exercise the cut-short path; production keeps the five minutes
   * that a queued local stack needs.
   */
  streamIdleTimeoutMs?: number;
  /**
   * The turn's cancellation signal — a reader's stop, or a disconnect.
   *
   * Distinct from the stage's own deadline: this one aborts the stream at once,
   * wherever it is, and what was already written is kept.
   */
  signal?: AbortSignal;
  /** Where the answer call and the answer step are recorded. */
  recorder?: TraceRecorder;
  /**
   * The tools that failed during the turn.
   *
   * The answer says what failed: a reader who is not told cannot tell a turn
   * that found nothing from a turn whose search broke. Empty on a turn where
   * nothing failed, which is every turn that was not recovering from one.
   */
  failures?: ToolFailure[];
  /**
   * An answer a tool wrote itself, streamed verbatim instead of calling the
   * model.
   *
   * Present when the tool rendered its result deterministically (a table fence
   * that survives reload) and a model asked to answer would only enumerate the
   * same rows again. The stage streams it, appends any failure note, and records
   * the answer step — but makes no model call and captures no thinking.
   */
  deterministicAnswer?: string;
}

export type AnswerStageResult =
  /**
   * No answer. `stopped` says whether the reader cancelled the turn: a stop
   * with nothing written is a card, while a provider failure is an error, and
   * the two must not be reported as each other.
   */
  | { completed: false; stopped: boolean }
  | {
      completed: true;
      /** The answer as finalised (thinking stripped, cut note appended). */
      fullResponse: string;
    };

/**
 * The message a client sees when the provider did not answer.
 *
 * A refusal and a dead socket need different advice: the first is fixed with
 * a key or a wait, the second with a running server. Both name the endpoint,
 * so the reader can tell which door to open.
 */
function describeProviderFailure(error: unknown, endpoint: ModelEndpoint): string {
  if (error instanceof ModelCallError && error.failure === "refused") {
    // The refusal carries its own advice; the endpoint classifier only adds
    // the address, which is what the reader needs to act on it.
    return describeEndpointFailure(
      new Error(refusalMessage(error.status ?? 0, error.headers, error.body, endpoint.provider)),
      endpoint,
    );
  }
  return describeEndpointFailure(error, endpoint);
}

/**
 * The advice a refusal carries.
 *
 * The status decides the words: a rate limit, a missing key and an outage
 * are three different problems, and a reader who is told only "failed" has
 * to guess which one they are looking at.
 */
function refusalMessage(status: number, headers: Headers, body: string, provider: string): string {
  if (status === 429) {
    const retryAfter = headers.get("retry-after") || headers.get("x-ratelimit-reset-requests");
    const hint = retryAfter ? ` Retry in ${retryAfter}s.` : " Please wait a moment and try again.";
    return `Rate limit reached (429).${hint}\n\nIf this keeps happening, check your API quota in **Settings → AI Configuration**.`;
  }
  if (status === 401 || status === 403) {
    return `API authentication failed (${status}). Please verify your **${provider}** API key in **Settings → AI Configuration**.`;
  }
  if (status >= 500) {
    return `The **${provider}** service is temporarily unavailable (${status}). Please try again in a moment.`;
  }
  const bodyHint = body ? `: ${body.slice(0, 200)}` : "";
  return `AI request failed (${status})${bodyHint}`;
}

/**
 * Stream the answer.
 *
 * Reads the provider's SSE stream, strips thinking blocks, guards against
 * repetition collapse, appends the cut-short note when a stalled stream kept a
 * partial answer, and sends a visible fallback when the model produced nothing.
 *
 * Provider failures end the turn as `{ completed: false }` after telling the
 * client why; they never throw.
 */
export async function streamAnswer(input: AnswerStageInput): Promise<AnswerStageResult> {
  const {
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    systemMessage,
    conversationHistory,
    locale,
    decision,
    complexEndpoint: complexEp,
    baseEndpoint: baseEp,
    useReasoning = false,
    messages: wsMsg,
    envRecords,
    promptSections,
    streamIdleTimeoutMs = 300_000,
    signal: turnSignal,
    recorder,
    failures = [],
    deterministicAnswer,
  } = input;

  // ── Call LLM with streaming — uses complex endpoint ──────────────────
  let fullResponse = "";
  // Track whether we're inside a <think>...</think> block so we can strip
  // reasoning tokens that local models (Qwen3, DeepSeek-R1) emit before the
  // actual answer. Without this, the user sees the raw thinking chain or
  // gets an empty response when thinking exhausts max_tokens.
  let insideThinkBlock = false;
  // Track if the model sent reasoning_content (pure-thinking model with no content)
  let sawReasoningContentOnly = false;
  let reasoningContentChars = 0;
  // The model's own thinking, captured server-side when the tenant asked for it.
  // It is never streamed and never persisted: the raw chain can hold the
  // tenant's own documents and it is long. Only a short summary of it — written
  // by one cheap call to the base model — reaches the trace.
  let thinkingChain = "";
  // Stream identity: upstream tags every streamed chunk with a stream id and
  // a monotonically increasing index so a client can tell chunks apart from
  // a later turn's and detect gaps. The turn's query id is the stream id.
  let streamIndex = 0;

  /**
   * Append a note to the answer and show it to the reader as it arrives.
   *
   * A note is a fact about the turn that the model did not write: the answer
   * says so, and the reader sees it in the same stream rather than learning
   * about it from a panel they may never open.
   */
  const appendNote = (note: string): void => {
    fullResponse += note;
    send({
      type: "text",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      stream_id: query_id,
      stream_index: streamIndex++,
      payload: { type: "response", metadata: null, objects: [{ text: note }] },
    });
  };

  // The answer's own start, kept here so the trace can report how long the
  // answer took whether a model wrote it or a tool did.
  const llmTs = Date.now();

  /**
   * Finalise the answer once its text is complete: say what failed, mark the
   * end of the stream, and record the answer step. Shared by both paths — a
   * model that streamed an answer and a tool that wrote one deterministically
   * — so the two cannot drift apart in what the reader is told or what the
   * trace records.
   */
  const finalizeAnswer = (opts: {
    modelCalled: boolean;
    thinking?: ThinkingState;
    thinkingSummary?: string;
  }): AnswerStageResult => {
    // The answer says what failed, after the text: a turn whose model produced
    // nothing must not lose the reason its answer is thin.
    if (failures.length > 0) {
      const lines = distinctFailures(failures).map(
        (failure) => `> ⚠️ ${failureSentence(failure, wsMsg)}`,
      );
      appendNote(`\n\n${lines.join("\n")}`);
    }

    // End-of-stream marker (upstream's `end` chunk): the answer text is
    // complete even though the turn is not — title generation, the audit and
    // persistence all still run. Without this the client could only learn the
    // answer was finished when the whole turn closed.
    send({
      type: "text",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      stream_id: query_id,
      stream_end: true,
      payload: { type: "end", metadata: null, objects: [] },
    });

    // A deterministic answer sent no prompt, so it reports none.
    const promptChars = opts.modelCalled
      ? systemMessage.length +
        query.length +
        conversationHistory.reduce((sum, message) => sum + (message.content?.length ?? 0), 0)
      : 0;
    recorder?.recordStep({
      kind: "answer",
      tool: decision.tool,
      // A deterministic answer called no model: the step says so rather than
      // naming an endpoint that was never asked.
      ...(opts.modelCalled
        ? { model: complexEp.model, provider: complexEp.provider }
        : { note: "Rendered deterministically from the tool result; no answer model was called." }),
      duration_ms: Date.now() - llmTs,
      prompt_chars: promptChars,
      response_chars: fullResponse.length,
      ...(promptSections && promptSections.length > 0 ? { prompt_sections: promptSections } : {}),
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.thinkingSummary ? { thinking_summary: opts.thinkingSummary } : {}),
    });
    return { completed: true, fullResponse };
  };

  // A tool that wrote its own answer: stream it verbatim and finalise. No model
  // call, no thinking, no stream to stall — the result is already made, and a
  // model asked to answer would only render the same rows a second time.
  if (deterministicAnswer !== undefined) {
    appendNote(deterministicAnswer);
    return finalizeAnswer({ modelCalled: false });
  }

  // Timeout policy: generous windows for a queued local stack — 5 min to
  // first byte (the gpu gatekeeper may park the request), 5 min between
  // stream chunks. The previous single AbortSignal.timeout(60_000) covered
  // the whole request, so long answers were killed mid-stream at exactly
  // 60s wall-clock ("The operation timed out. Finished in 1m"). The idle
  // window is as generous as the first byte because a thinking model buffers
  // its reasoning silently: reasoning_content is never streamed, so a server
  // that is thinking looks idle. A reader who does not want to wait presses
  // stop, which is what the stop button is for.
  const llmAbort = new AbortController();
  let llmTimer: ReturnType<typeof setTimeout> | undefined;
  const armLlmTimeout = (ms: number) => {
    clearTimeout(llmTimer);
    llmTimer = setTimeout(
      () => llmAbort.abort(new DOMException("The operation timed out.", "TimeoutError")),
      ms,
    );
  };
  // A stop is forwarded to the stage's own controller, with its reason, so the
  // fetch is cancelled at once and the catch below can still tell a reader's
  // stop from the stage's deadline.
  const forwardStop = () => llmAbort.abort(turnSignal?.reason);
  if (turnSignal?.aborted) forwardStop();
  else turnSignal?.addEventListener("abort", forwardStop, { once: true });
  let llmStreamTimedOut = false;
  let llmStopped = false;
  // The id the call was recorded under, so the raw call can be completed with
  // the answer once the stream ends.
  let answerCallId = "";

  try {
    // Dynamic max_tokens based on the model's actual context window.
    // Cap local-model chat responses at 2048 tokens — 4096 lets repetition
    // collapse loops run for minutes burning tokens on repeated paragraphs.
    // Cloud providers (OpenAI, OpenRouter, Anthropic) keep the full 4096 budget.
    const isLocalProvider = complexEp.provider === "local" || complexEp.provider === "ollama";
    const chatBudget = isLocalProvider ? 2048 : 4096;
    const chatMaxTokens = getMaxOutputTokens(complexEp.model, "chat", chatBudget);
    const contextRecordCount = envRecords.length;
    const contextChars = envRecords.reduce((s, r) => s + String(r.content ?? "").length, 0);

    plog("LLM_CALL_START", {
      model: complexEp.model,
      provider: complexEp.provider,
      url: complexEp.url,
      maxTokens: chatMaxTokens,
      contextRecords: contextRecordCount,
      contextChars,
      tool: decision.tool,
    });

    armLlmTimeout(300_000); // time to first byte (queue wait + prefill)
    const llmRes = await callModel({
      kind: "answer",
      endpoint: complexEp,
      body: {
        model: complexEp.model, // complex model for actual query answering
        messages: [
          { role: "system", content: systemMessage },
          // The previous turns, only when this question leans on them: a
          // self-contained question costs zero history tokens.
          ...buildConversationMessages(query, conversationHistory, locale),
          // /no_think: disables Qwen3/DeepSeek thinking chain — saves tokens for the actual answer.
          // Without this, thinking models fill max_tokens with <think>...</think>
          // and may return empty content. A tenant that asked for thinking gets
          // the plain question instead, so the model is free to think.
          { role: "user", content: useReasoning ? query : `/no_think\n${query}` },
        ],
        stream: true,
        max_tokens: chatMaxTokens,
        temperature: 0.5, // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500).
        // Prevents the model from filling max_tokens with <think>...</think> chains
        // and returning empty content. Silently ignored by non-thinking models.
        // A tenant that asked for thinking keeps it: the chain is what the
        // trace summarises.
        ...(isLocalProvider && !useReasoning
          ? {
              enable_thinking: false,
              chat_template_kwargs: { enable_thinking: false },
            }
          : {}),
        // ── Repetition collapse prevention ───────────────────────────────────
        // Local models (Qwen3, DeepSeek) can enter degenerate loops where they
        // repeat the same bullet point 50+ times until max_tokens is exhausted.
        // repetition_penalty > 1.0 penalises re-using the same tokens; supported
        // by llama-server and Ollama — cloud APIs silently ignore unknown fields.
        // frequency_penalty provides a complementary cumulative penalty.
        ...(isLocalProvider ? { repetition_penalty: 1.15, frequency_penalty: 0.1 } : {}),
      },
      signal: llmAbort.signal,
      stream: true,
      recorder,
    });
    answerCallId = llmRes.call_id;

    if (llmRes.stream === null) {
      // The provider answered with no body at all: there is nothing to read,
      // so the turn ends the way any other unanswered request ends.
      throw new ModelCallError(`AI request failed (${llmRes.status})`, {
        failure: "malformed",
        status: llmRes.status,
      });
    }

    // Stream SSE chunks
    const reader = llmRes.stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      armLlmTimeout(streamIdleTimeoutMs); // idle: only abort when the stream truly stalls
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const stripped = line.replace(/^data:\s*/, "").trim();
        if (!stripped || stripped === "[DONE]") continue;
        try {
          const chunk = JSON.parse(stripped);
          // Some servers (qwen3-thinking, DeepSeek-R1 via OpenRouter) emit the actual
          // answer in `reasoning_content` when thinking is separated from content.
          // Fall back to reasoning_content only when content is absent.
          const rawDelta = chunk?.choices?.[0]?.delta;
          // NEVER stream reasoning_content — it is the model's internal thinking chain.
          // Using it as a delta fallback causes the reasoning to appear in the chat.
          // Only use content. If the model exclusively uses reasoning_content (very rare),
          // it will be caught in the post-stream fullResponse-empty fallback below.
          let delta: string = rawDelta?.content ?? "";
          // Track reasoning_content for diagnostics (never stream it — it's internal chain-of-thought)
          if (rawDelta?.reasoning_content) {
            reasoningContentChars += rawDelta.reasoning_content.length;
            if (!delta) sawReasoningContentOnly = true;
            // The second channel a thinking model uses. Captured like the
            // `<think>` block below, and never streamed either way.
            if (useReasoning) thinkingChain += rawDelta.reasoning_content;
          }
          if (delta) {
            // Strip <think>...</think> blocks from the delta stream.
            // Thinking models may emit these even with /no_think.
            // We track state across chunks since <think> and </think> may
            // arrive in different SSE frames.
            let cleanDelta = "";
            for (let ci = 0; ci < delta.length; ci++) {
              if (!insideThinkBlock && delta.startsWith("<think>", ci)) {
                insideThinkBlock = true;
                ci += "<think>".length - 1; // skip the tag
                continue;
              }
              if (insideThinkBlock && delta.startsWith("</think>", ci)) {
                insideThinkBlock = false;
                ci += "</think>".length - 1;
                continue;
              }
              if (insideThinkBlock) {
                // Inside the block the text is the model's thinking, not the
                // answer. It is kept only when the tenant asked for it, and it
                // never reaches a socket frame.
                if (useReasoning) thinkingChain += delta[ci];
                continue;
              }
              cleanDelta += delta[ci];
            }
            delta = cleanDelta;

            if (delta) {
              fullResponse += delta;
              // Payload must match ResponsePayload shape for RenderChat to render it
              send({
                type: "text",
                id: query_id,
                user_id,
                conversation_id,
                query_id,
                stream_id: query_id,
                stream_index: streamIndex++,
                payload: {
                  type: "response",
                  metadata: null,
                  objects: [{ text: delta }],
                },
              });
            }
          }
        } catch {
          // Malformed SSE chunk — skip
        }
      }
    }
    plog("LLM_CALL_DONE", {
      model: complexEp.model,
      durationMs: Date.now() - llmTs,
      responseLen: fullResponse.length,
      thinkingStripped: insideThinkBlock,
      sawReasoningContentOnly,
      reasoningContentChars,
    });
    // If the model exhausted max_tokens inside a <think> block, the actual answer
    // was never emitted. Distinguish this from a generic empty response so the
    // fallback message can give a more actionable hint.
    if (!fullResponse.trim() && insideThinkBlock) {
      plog(
        "LLM_THINK_OVERFLOW",
        { model: complexEp.model, maxTokens: chatMaxTokens, reasoningContentChars },
        "warn",
      );
    }
    if (!fullResponse.trim() && sawReasoningContentOnly) {
      plog(
        "LLM_REASONING_ONLY",
        {
          model: complexEp.model,
          reasoningContentChars,
          hint: "Model used reasoning_content but no content — thinking mode not disabled",
        },
        "warn",
      );
    }
  } catch (llmErr) {
    const errMsg = (llmErr as Error).message;
    // Our own abort sets signal.aborted — handle it apart from provider/auth
    // errors so a stalled-but-partial answer keeps whatever was already
    // streamed. A stop is a third case: the reader asked for it, so it is
    // neither a fault to report nor a timeout to apologise for.
    if (llmAbort.signal.aborted) {
      if (llmAbort.signal.reason instanceof TurnStopped) {
        plog("LLM_STOPPED", { model: complexEp.model, responseLen: fullResponse.length });
        if (!fullResponse.trim()) return { completed: false, stopped: true };
        llmStopped = true;
      } else if (fullResponse.trim()) {
        llmStreamTimedOut = true;
        plog(
          "LLM_TIMEOUT_PARTIAL",
          { model: complexEp.model, responseLen: fullResponse.length },
          "warn",
        );
      } else {
        plog("LLM_CALL_TIMEOUT", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
        send({
          type: "error",
          id: query_id,
          user_id,
          conversation_id,
          query_id,
          payload: { text: wsMsg.chat.modelTimedOut, error: "model_timeout" },
        });
        return { completed: false, stopped: false };
      }
    } else {
      plog("LLM_CALL_ERROR", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
      // A transport failure names no endpoint, so "unable to connect" alone
      // leaves the reader no way to tell a closed door from a dead model
      // server. The endpoint is named in the message the client receives.
      const failureMsg = describeProviderFailure(llmErr, complexEp);
      send({
        type: "error",
        id: query_id,
        user_id,
        conversation_id,
        query_id,
        payload: { text: failureMsg, error: failureMsg },
      });
      return { completed: false, stopped: false };
    }
  } finally {
    clearTimeout(llmTimer);
    turnSignal?.removeEventListener("abort", forwardStop);
  }

  // A stop or a mid-stream timeout with partial content: keep the answer
  // visible and say why it is short, before it is finalized/persisted below.
  if (llmStopped) {
    appendNote(`\n\n> ⚠️ ${wsMsg.chat.stopped}`);
  }
  if (llmStreamTimedOut) {
    appendNote(`\n\n> ⚠️ ${wsMsg.chat.streamCutShort}`);
  }

  // ── Fallback: empty response guard ────────────────────────────────────
  // If the LLM spent all tokens on thinking or returned nothing, send
  // a visible message so the user doesn't see a blank reply.
  if (!fullResponse.trim()) {
    const fallbackMsg = insideThinkBlock
      ? "The model spent its entire token budget on reasoning and did not produce a final answer. Try switching to a **non-thinking model** in **Settings → AI Configuration**, or ask a shorter question."
      : sawReasoningContentOnly
        ? "The model returned its response in the reasoning channel only (thinking-only output). Please **disable thinking mode** in your local stack or switch to a non-thinking model variant."
        : "I wasn't able to generate a response. This can happen when the model doesn't output to the content channel. Please try again, or **switch to a different model** in **Settings → AI Configuration**.";
    fullResponse = fallbackMsg;
    send({
      type: "text",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      stream_id: query_id,
      stream_index: streamIndex,
      payload: {
        type: "response",
        metadata: null,
        objects: [{ text: fallbackMsg }],
      },
    });
  }

  // The raw call is completed here: a streaming call is recorded when its
  // headers arrive, and again now that the answer is known. It is completed
  // before the summary call so the two raw calls keep their real order.
  if (answerCallId) {
    recorder?.completeCall(answerCallId, {
      response: { text: fullResponse },
      duration_ms: Date.now() - llmTs,
    });
  }

  // ── The turn's thinking ───────────────────────────────────────────────
  // Three outcomes, and they are not the same thing: no chain at all
  // (`unavailable` — the honest answer for a cloud provider, and no extra
  // call is made), a chain that could not be summarised (`captured`), and a
  // chain the base model summarised (`summarized`).
  //
  // A tenant that never asked for thinking gets nothing here: the model was
  // not asked to think, so the trace says nothing about thinking.
  let thinking: ThinkingState | undefined;
  let thinkingSummary: string | undefined;
  if (useReasoning) {
    const summarized = baseEp
      ? await summarizeThinking({
          endpoint: baseEp,
          chain: thinkingChain,
          query,
          recorder,
        })
      : { thinking: "captured" as const };
    thinking = summarized.thinking;
    thinkingSummary = summarized.summary;
  }

  // The failure note, the end-of-stream marker and the answer step are shared
  // with the deterministic path, so both finalize the answer the same way.
  return finalizeAnswer({ modelCalled: true, thinking, thinkingSummary });
}
