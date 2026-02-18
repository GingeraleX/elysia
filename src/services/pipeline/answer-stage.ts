import type { AgentDecision } from "../agent-service";
import type { EnvRecord } from "../brain/brain-service";
import { buildConversationMessages } from "./conversation-messages";
import type { ModelEndpoint } from "../model-registry";
import { getMaxOutputTokens } from "../model-registry";
import { plog } from "../pipeline-logger";
import type { FrameSender } from "./frame-sender";

interface Messages {
  chat: Record<string, string>;
}

export interface AnswerStageInput {
  emit: FrameSender;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  systemMessage: string;
  conversationHistory: Array<{ role?: string; content?: string }>;
  decision: AgentDecision;
  complexEndpoint: ModelEndpoint;
  messages: Messages;
  /** Records retrieved for this turn, used for the context log and budget. */
  envRecords: EnvRecord[];
  /**
   * How long a stream may stall between chunks before it is aborted. Tests set
   * it low to exercise the cut-short path; production keeps the five minutes
   * that a queued local stack needs.
   */
  streamIdleTimeoutMs?: number;
}

export type AnswerStageResult =
  | { completed: false }
  | {
      completed: true;
      /** The answer as finalised (thinking stripped, cut note appended). */
      fullResponse: string;
    };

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
    decision,
    complexEndpoint: complexEp,
    messages: wsMsg,
    envRecords,
    streamIdleTimeoutMs = 120_000,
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
      // Stream identity: upstream tags every streamed chunk with a stream id and
      // a monotonically increasing index so a client can tell chunks apart from
      // a later turn's and detect gaps. The turn's query id is the stream id.
      let streamIndex = 0;

      // Timeout policy: generous windows for a queued local stack — 5 min to
      // first byte (the gpu gatekeeper may park the request), 2 min between
      // stream chunks. The previous single AbortSignal.timeout(60_000) covered
      // the whole request, so long answers were killed mid-stream at exactly
      // 60s wall-clock ("The operation timed out. Finished in 1m").
      const llmAbort = new AbortController();
      let llmTimer: ReturnType<typeof setTimeout> | undefined;
      const armLlmTimeout = (ms: number) => {
        clearTimeout(llmTimer);
        llmTimer = setTimeout(
          () => llmAbort.abort(new DOMException("The operation timed out.", "TimeoutError")),
          ms,
        );
      };
      let llmStreamTimedOut = false;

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
        const llmTs = Date.now();

        const llmHeaders: Record<string, string> = { "Content-Type": "application/json" };
        if (complexEp.apiKey) llmHeaders["Authorization"] = `Bearer ${complexEp.apiKey}`;

        armLlmTimeout(300_000); // time to first byte (queue wait + prefill)
        const llmRes = await fetch(complexEp.url, {
          method: "POST",
          headers: llmHeaders,
          body: JSON.stringify({
            model: complexEp.model, // complex model for actual query answering
            messages: [
              { role: "system", content: systemMessage },
              // ── Smart conversation recall (token-efficient) ─────────────────────
              // Only injects history messages when the user's query references prior context.
              // Fresh questions get zero history tokens. Follow-ups get last 2-4 turns.
              ...buildConversationMessages(query, conversationHistory),
              // /no_think: disables Qwen3/DeepSeek thinking chain — saves tokens for the actual answer.
              // Without this, thinking models fill max_tokens with <think>...</think>
              // and may return empty content.
              { role: "user", content: `/no_think\n${query}` },
            ],
            stream: true,
            max_tokens: chatMaxTokens,
            temperature: 0.5, // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500).
            // Prevents the model from filling max_tokens with <think>...</think> chains
            // and returning empty content. Silently ignored by non-thinking models.
            ...(isLocalProvider ? {
              enable_thinking: false,
              chat_template_kwargs: { enable_thinking: false },
            } : {}),
            // ── Repetition collapse prevention ───────────────────────────────────
            // Local models (Qwen3, DeepSeek) can enter degenerate loops where they
            // repeat the same bullet point 50+ times until max_tokens is exhausted.
            // repetition_penalty > 1.0 penalises re-using the same tokens; supported
            // by llama-server and Ollama — cloud APIs silently ignore unknown fields.
            // frequency_penalty provides a complementary cumulative penalty.
            ...(isLocalProvider
              ? { repetition_penalty: 1.15, frequency_penalty: 0.1 }
              : {}),
          }),
          signal: llmAbort.signal,
        });

        if (!llmRes.ok || !llmRes.body) {
          // Read response body for richer error details
          let errorBody = "";
          try { errorBody = await llmRes.text(); } catch { /* ignore */ }

          if (llmRes.status === 429) {
            const retryAfter = llmRes.headers.get("retry-after") || llmRes.headers.get("x-ratelimit-reset-requests");
            const hint = retryAfter ? ` Retry in ${retryAfter}s.` : " Please wait a moment and try again.";
            throw new Error(`Rate limit reached (429).${hint}\n\nIf this keeps happening, check your API quota in **Settings → AI Configuration**.`);
          } else if (llmRes.status === 401 || llmRes.status === 403) {
            throw new Error(`API authentication failed (${llmRes.status}). Please verify your **${complexEp.provider}** API key in **Settings → AI Configuration**.`);
          } else if (llmRes.status >= 500) {
            throw new Error(`The **${complexEp.provider}** service is temporarily unavailable (${llmRes.status}). Please try again in a moment.`);
          } else {
            const bodyHint = errorBody ? `: ${errorBody.slice(0, 200)}` : "";
            throw new Error(`AI request failed (${llmRes.status})${bodyHint}`);
          }
        }

        // Stream SSE chunks
        const reader = llmRes.body.getReader();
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
                  if (!insideThinkBlock) {
                    cleanDelta += delta[ci];
                  }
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
        clearTimeout(llmTimer);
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
          plog("LLM_THINK_OVERFLOW", { model: complexEp.model, maxTokens: chatMaxTokens, reasoningContentChars }, "warn");
        }
        if (!fullResponse.trim() && sawReasoningContentOnly) {
          plog("LLM_REASONING_ONLY", { model: complexEp.model, reasoningContentChars, hint: "Model used reasoning_content but no content — thinking mode not disabled" }, "warn");
        }
      } catch (llmErr) {
        clearTimeout(llmTimer);
        const errMsg = (llmErr as Error).message;
        // Our own abort (connect or idle timeout) sets signal.aborted — handle
        // it apart from provider/auth errors so a stalled-but-partial answer
        // keeps whatever was already streamed.
        if (llmAbort.signal.aborted) {
          if (fullResponse.trim()) {
            llmStreamTimedOut = true;
            plog("LLM_TIMEOUT_PARTIAL", { model: complexEp.model, responseLen: fullResponse.length }, "warn");
          } else {
            plog("LLM_CALL_TIMEOUT", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
            send({ type: "error", id: query_id, user_id, conversation_id, query_id, payload: { text: wsMsg.chat.modelTimedOut, error: "model_timeout" } });
            return { completed: false };
          }
        } else {
          plog("LLM_CALL_ERROR", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
          send({ type: "error", id: query_id, user_id, conversation_id, query_id, payload: { text: errMsg, error: errMsg } });
          return { completed: false };
        }
      }

      // Mid-stream timeout with partial content: keep the answer visible and
      // say it was cut short, before it is finalized/persisted below.
      if (llmStreamTimedOut) {
        const cutNote = `\n\n> ⚠️ ${wsMsg.chat.streamCutShort}`;
        fullResponse += cutNote;
        send({
          type: "text",
          id: query_id,
          user_id,
          conversation_id,
          query_id,
          stream_id: query_id,
          stream_index: streamIndex++,
          payload: { type: "response", metadata: null, objects: [{ text: cutNote }] },
        });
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
          stream_index: streamIndex++,
          payload: {
            type: "response",
            metadata: null,
            objects: [{ text: fallbackMsg }],
          },
        });
      }

      // End-of-stream marker (upstream's `end` chunk): the answer text is
      // complete even though the turn is not — title generation, the audit and
      // persistence all still run. Without this the client could only learn the
      // answer was finished when the whole turn closed, so the streaming
      // affordance outlived the stream it was describing.
      send({
        type: "text",
        id: query_id,
        user_id,
        conversation_id,
        query_id,
        stream_id: query_id,
        stream_end: true,
        // `end` is its own payload type, mirroring upstream's end chunk: a
        // consumer that does not know `stream_end` still cannot mistake this
        // for an empty piece of the answer.
        payload: { type: "end", metadata: null, objects: [] },
      });
      // The answer is final from here on (title generation and persistence
      // happen afterwards), so this is the honest end-of-answer timestamp.

  return { completed: true, fullResponse };
}
