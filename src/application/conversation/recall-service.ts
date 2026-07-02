/**
 * Answering from what the conversation already said.
 *
 * The recall's whole job is to assemble the section the answer model reads: the
 * earlier turns worth keeping, in the order they happened, marked with what the
 * reader thought of them, followed by the rules that keep the answer strict.
 *
 * It retrieves nothing. That is the point — the defect this exists for was a
 * turn that searched the dataset when the reader asked for the items they had
 * just been shown.
 */

import { conversationSection } from "../../domain/brain/conversation-section";
import type { DisplayHint } from "../../domain/brain/display-hint";
import { rankForRecall } from "../../domain/conversation/recall-ranking";
import { recallDirective, type RecallKind } from "../../domain/conversation/recall-policy";
import type { WeaviateService } from "../../infrastructure/weaviate/service";
import type { ConversationSelector } from "./conversation-selector";

/** Where the ratings cast on a conversation's turns are read from. */
export type ConversationVotesPort = Pick<WeaviateService, "feedbackForConversation">;

/** What the recall is asked to answer, and from whose conversation. */
export interface RecallInput {
  userId: string;
  conversationId: string;
  kind: RecallKind;
  displayHint?: DisplayHint;
}

/** What the recall assembled. */
export interface Recall {
  /** The section the answer model reads. */
  section: string;
  /** How many earlier turns it was built from. */
  turnCount: number;
}

export interface RecallDeps {
  turns: ConversationSelector;
  votes: ConversationVotesPort;
}

/**
 * Read the conversation and build the recall's section.
 *
 * The votes are read as the asking user too: a rating is filed under the reader
 * who cast it, so reading another reader's votes would both leak them and mark
 * this reader's turns with someone else's opinion.
 */
export async function recallConversation(deps: RecallDeps, request: RecallInput): Promise<Recall> {
  const { userId, conversationId } = request;
  const [priors, votes] = await Promise.all([
    deps.turns.select(userId, conversationId),
    deps.votes.feedbackForConversation(userId, conversationId),
  ]);

  const ranked = rankForRecall(priors, votes);
  const directive = recallDirective({
    kind: request.kind,
    hasPriorTurns: ranked.length > 0,
    ...(request.displayHint ? { displayHint: request.displayHint } : {}),
  });

  return { section: conversationSection(ranked, directive), turnCount: ranked.length };
}
