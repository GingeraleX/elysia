import type { Locale } from "@enviria/contracts/locale";
import { classifyFollowUp } from "../../../domain/conversation/follow-up";
import { vocabularyFor } from "../../../domain/conversation/vocabulary";
import { TURN_CONTENT_BUDGET, trimTurnContent } from "../../../domain/conversation/turn-content";

/** How many of the most recent turns the answer model is shown. */
const RECENT_TURNS = 4;

/**
 * The previous turns a question is allowed to lean on.
 *
 * A self-contained question gets none: folding history into every answer costs
 * tokens and invites the model to answer the previous question again. Anything
 * that refers back — a question about what was said, a request to re-present it,
 * a request for more on the same subject — gets the recent turns, in the
 * language the turn is actually in.
 */
export function buildConversationMessages(
  query: string,
  history: Array<{ role?: string; content?: string; type?: string; text?: string }>,
  locale: Locale,
): Array<{ role: string; content: string }> {
  if (!history || history.length === 0) return [];
  if (classifyFollowUp(query, vocabularyFor(locale)) === "fresh") return [];

  return history
    .slice(-RECENT_TURNS)
    .map((turn) => ({
      role: turn.role === "assistant" || turn.type === "system" ? "assistant" : "user",
      content: trimTurnContent(turn.content || turn.text || "", TURN_CONTENT_BUDGET),
    }))
    .filter((message) => message.content.length > 0);
}
