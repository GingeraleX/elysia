/**
 * Deleting a conversation, everywhere it is kept.
 *
 * A conversation is not one row. The transcript is a row, the ratings are rows
 * of their own — each carrying the whole turn as JSON, which is what a re-run
 * reads back — and the raw audit is a buffer in this process. Deleting only the
 * transcript left the answers readable through the votes, so "delete" did not
 * mean gone.
 *
 * The order is the rule: children before the parent. If clearing the votes
 * fails, the transcript stays and the delete can be tried again; the other
 * order leaves a live conversation whose history has already been destroyed,
 * and no way to tell that it happened.
 */

/** What a delete must clear. Each member is scoped to the reader who asked. */
export interface ConversationDeletionPort {
  /** The votes on the conversation, and the histories they kept. */
  deleteFeedbackForConversation(userId: string, conversationId: string): Promise<void>;
  /** The transcript row. */
  deleteTree(userId: string, conversationId: string): Promise<void>;
  /** The in-process raw audit buffer, which does not die with a Weaviate row. */
  purgeRawAudit(conversationId: string): void;
}

export async function deleteConversation(
  port: ConversationDeletionPort,
  userId: string,
  conversationId: string,
): Promise<void> {
  await port.deleteFeedbackForConversation(userId, conversationId);
  await port.deleteTree(userId, conversationId);
  port.purgeRawAudit(conversationId);
}
