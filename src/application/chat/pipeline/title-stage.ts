import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import { sanitizeTitle } from "../conversation-title";
import type { FrameSender } from "./frame-sender";
import { plog } from "../../../shared/pipeline-logger";
import type { ChatTurnService } from "../chat-turn-port";

export interface TitleStageInput {
  service: ChatTurnService;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  answer: string;
  baseEndpoint: ModelEndpoint;
  complexEndpoint: ModelEndpoint;
  send: FrameSender;
}

export interface TitleStageResult {
  title: string;
  /** The transcript as it stood before this turn, needed by the persist stage. */
  previousTurns: unknown[];
}

/**
 * Name the conversation once, on the first turn, and keep that name afterwards.
 *
 * Generated AFTER the answer so it can name the topic rather than echo the
 * prompt, and emitted to the client so the sidebar updates without a reload.
 * Never throws: a turn with no title still persists under the sanitised query.
 */
export async function generateTitle(input: TitleStageInput): Promise<TitleStageResult> {
  let storedTitle = "";
  let previousTurns: unknown[] = [];
  try {
    const meta = await input.service.loadConversationMeta(input.userId, input.conversationId);
    storedTitle = meta.title ?? "";
    previousTurns = meta.rebuild;
  } catch {
    /* non-fatal: treated as a first turn */
  }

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
        const res = await fetch(ep.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${ep.apiKey}` },
          body: JSON.stringify({
            model: ep.model,
            messages: [
              {
                role: "system",
                // A JSON contract, not a prose instruction: the gateway routes
                // "auto" to whatever model is free, and some of them parrot
                // instructions back ("We need answer title only") instead of
                // following them. A bare JSON field is far harder to echo, and
                // sanitizeTitle rejects the echo anyway.
                content:
                  'Name this chat. Reply with a JSON object like {"title":"Pricing comparison"} and nothing else.',
              },
              // /no_think: disables the Qwen3 thinking chain — saves tokens.
              { role: "user", content: `/no_think\n${exchangeSummary}` },
            ],
            max_tokens: 40,
            temperature: 0.3,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return "";
        const parsed = (await res.json()) as {
          choices?: { message?: { content?: string } }[];
        };
        const raw = parsed?.choices?.[0]?.message?.content?.trim() ?? "";
        // Accept the JSON contract, or the bare title when the model skipped it.
        const jsonTitle = raw.match(/\{\s*["']title["']\s*:\s*["']([^"']{2,90})["']/i)?.[1];
        return jsonTitle ?? raw;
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

  return { title: conversationTitle, previousTurns };
}
