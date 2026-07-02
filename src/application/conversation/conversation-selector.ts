/**
 * Which earlier turns a recall is offered.
 *
 * The recall does not read the store itself: what counts as "earlier" is a
 * policy, and it is the one part of this feature that grows — a conversation's
 * own turns today, the reader's other conversations when they ask for it. So the
 * reading is a port, and the recall depends on the port rather than on a
 * transcript table.
 *
 * Every implementation reads as the asking user. A selector that read by
 * conversation id alone would hand one reader another reader's conversation.
 */

import type { PriorTurn } from "../../domain/conversation/prior-turn";
import { priorTurnsFrom } from "../../domain/conversation/prior-turn";
import type { WeaviateService } from "../../infrastructure/weaviate/service";

/** Where a conversation's transcript is read from. */
export type TranscriptPort = Pick<WeaviateService, "loadTree">;

/** The earlier turns a recall may answer from, oldest first. */
export interface ConversationSelector {
  select(userId: string, conversationId: string): Promise<PriorTurn[]>;
}

/**
 * The turns of this conversation.
 *
 * A transcript that cannot be read is an empty one: a recall with nothing to
 * answer from says so and offers to search, which is a better answer than a
 * failed turn.
 */
export function recentSelector(transcripts: TranscriptPort): ConversationSelector {
  return {
    select: async (userId, conversationId) => {
      try {
        return priorTurnsFrom(await transcripts.loadTree(userId, conversationId));
      } catch {
        return [];
      }
    },
  };
}
