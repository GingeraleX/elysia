/**
 * What the conversation looked like before this turn.
 *
 * Two stages need it: the title stage, which must not rename a conversation
 * that already has a name, and the reflection, which must see the turns that
 * came before. Loading it once and handing it to both is the difference
 * between one round-trip and two, and between two stages that agree about
 * which turns are "earlier".
 *
 * A conversation that cannot be read is treated as a first turn: the title
 * falls back to the query, and the reflection has nothing to read. That is the
 * behaviour the title stage had on its own before the two were joined.
 */

import type { ChatTurnService } from "../chat-turn-port";

export interface ConversationContext {
  /** The conversation's stored name. Empty when it has none yet. */
  title: string;
  /** The transcript as it stood before this turn. */
  previousTurns: unknown[];
}

/**
 * Read the conversation's title and transcript.
 *
 * Never throws: the caller gets an empty context rather than an error, because
 * a turn that cannot read its own conversation still has an answer to deliver.
 */
export async function loadConversationContext(
  service: ChatTurnService,
  userId: string,
  conversationId: string,
): Promise<ConversationContext> {
  try {
    const meta = await service.loadConversationMeta(userId, conversationId);
    return { title: meta.title ?? "", previousTurns: meta.rebuild };
  } catch {
    return { title: "", previousTurns: [] };
  }
}
