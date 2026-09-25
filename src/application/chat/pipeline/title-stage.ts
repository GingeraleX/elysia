import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import type { Locale } from "../../../domain/locales";
import { sanitizeTitle, titleSystemPrompt } from "../conversation-title";
import type { FrameSender } from "./frame-sender";
import { plog } from "../../../shared/pipeline-logger";
import { callModel, ModelCallError } from "../../llm/call-model";
import { answerText } from "../../llm/model-answer";
import type { TraceRecorder } from "../../../domain/trace";

export interface TitleStageInput {
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  answer: string;
  /** The reader's resolved UI locale: the title is named in their language. */
  locale: Locale;
  /**
   * The conversation's stored name, read by the caller.
   *
   * The stage used to read it itself. Two stages need the conversation now —
   * this one and the reflection — so the read belongs to whoever orchestrates
   * the turn, and both get the same answer.
   */
  storedTitle: string;
  /** The transcript as it stood before this turn, read by the caller. */
  previousTurns: readonly unknown[];
  baseEndpoint: ModelEndpoint;
  complexEndpoint: ModelEndpoint;
  send: FrameSender;
  /** Where the title call and the title step are recorded. */
  recorder?: TraceRecorder;
  /**
   * The turn's cancellation signal.
   *
   * The title is written after the answer, so a reader who stopped the turn has
   * already got what they are going to get: naming it would spend another model
   * call on a question they withdrew.
   */
  signal?: AbortSignal;
}

export interface TitleStageResult {
  title: string;
}

/**
 * Name the conversation once, on the first turn, and keep that name afterwards.
 *
 * Generated AFTER the answer so it can name the topic rather than echo the
 * prompt, and emitted to the client so the sidebar updates without a reload.
 * Never throws: a turn with no title still persists under the sanitised query.
 */
export async function generateTitle(input: TitleStageInput): Promise<TitleStageResult> {
  const storedTitle = input.storedTitle;
  const previousTurns = input.previousTurns;

  // A stopped turn keeps the name it already has. The caller files it under the
  // sanitised query when there is none.
  if (input.signal?.aborted) return { title: storedTitle };

  const isFirstQuery = previousTurns.length === 0;
  let conversationTitle = storedTitle;

  try {
    // Generate on the first turn — and whenever the stored title is unusable
    // (legacy "Untitled" rows) — but never on later turns, so a good title
    // survives follow-ups and manual renames.
    const needsTitle = isFirstQuery || !storedTitle || storedTitle === "Untitled";
    if (needsTitle) {
      // The exchange summary, truncated to save tokens.
      const exchangeSummary = `User: ${input.query.slice(0, 200)}\nAssistant: ${input.answer.slice(0, 300)}`;

      // One title attempt. The cheap model is tried first; a tenant whose base
      // model answers "..." (or parrots the instruction) gets one retry on the
      // capable model rather than a question-echo in the sidebar.
      const askTitle = async (ep: ModelEndpoint): Promise<string> => {
        const startedAt = Date.now();
        try {
          const res = await callModel({
            kind: "title",
            endpoint: ep,
            body: {
              model: ep.model,
              messages: [
                {
                  role: "system",
                  content: titleSystemPrompt(input.locale),
                },
                // /no_think: disables the Qwen3 thinking chain — saves tokens.
                { role: "user", content: `/no_think\n${exchangeSummary}` },
              ],
              max_tokens: 40,
              temperature: 0.3,
            },
            timeoutMs: 10_000,
            recorder: input.recorder,
            ...(input.signal ? { signal: input.signal } : {}),
          });
          const raw = answerText(res.json).trim();
          input.recorder?.recordStep({
            kind: "title",
            model: ep.model,
            provider: ep.provider,
            duration_ms: Date.now() - startedAt,
            prompt_chars: exchangeSummary.length,
            response_chars: raw.length,
          });
          // Accept the JSON contract, or the bare title when the model skipped it.
          const jsonTitle = raw.match(/\{\s*["']title["']\s*:\s*["']([^"']{2,90})["']/i)?.[1];
          return jsonTitle ?? raw;
        } catch (err) {
          // A provider that refuses the request has no title to give, so the
          // turn keeps the sanitised query as its name. A transport failure is
          // left to the caller: a server that is not answering must not be
          // asked a second time.
          if (err instanceof ModelCallError && err.failure === "refused") return "";
          throw err;
        }
      };

      let rawTitle = await askTitle(input.baseEndpoint);
      const usable = sanitizeTitle(rawTitle, "") !== "New chat";
      if (!usable) {
        plog("TITLE_RETRY", {
          base: input.baseEndpoint.model,
          complex: input.complexEndpoint.model,
          raw: rawTitle.slice(0, 60),
        });
        rawTitle = await askTitle(input.complexEndpoint);
      }
      // Sanitised even on success: models wrap titles in quotes, markdown or a
      // "Title:" label, and the sidebar has room for 7 words.
      conversationTitle = sanitizeTitle(rawTitle, input.query);
      plog("TITLE_SET", {
        raw: rawTitle.slice(0, 80),
        title: conversationTitle,
        fallback: !usable && sanitizeTitle(rawTitle, "") === "New chat",
      });
    }

    if (conversationTitle) {
      input.send({
        type: "title",
        id: input.queryId,
        user_id: input.userId,
        conversation_id: input.conversationId,
        query_id: input.queryId,
        payload: { title: conversationTitle, error: "" },
      });
    }
  } catch {
    // Non-fatal — the turn still persists under the sanitised query.
    conversationTitle = conversationTitle || sanitizeTitle("", input.query);
  }

  return { title: conversationTitle };
}
