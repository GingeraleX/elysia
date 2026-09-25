import type { FeedbackHistory } from "@enviria/contracts";
import { historyFromTurns, type TurnLike } from "../../domain/feedback/history";

/**
 * Recording a rating — with the turn it was cast on.
 *
 * A rating on its own is a number nobody can act on. What makes it useful is
 * the turn: the question that was asked, the answer that came back and the
 * trace that says how it got there. So the rating is written **with** that
 * turn, and the history is assembled here, from the transcript the server
 * keeps, rather than from a payload the client could fill in however it liked.
 *
 * The server owns the truth of a turn, so it owns the truth of its history.
 */

/**
 * The transcript a rating is cast on.
 *
 * Narrower than the conversation port: a rating needs the turns of one
 * conversation and nothing else.
 */
export interface FeedbackTranscriptPort {
  /** The turns stored for a conversation, in the order they were filed. */
  loadTree: (userId: string, conversationId: string) => Promise<readonly TurnLike[]>;
}

/**
 * A vote, as the application writes it.
 *
 * The tenant and the history are always present — one of them may be empty,
 * but neither is absent, so a reader of a vote never has to wonder whether it
 * was cast on a turn or by whom.
 */
export interface FeedbackVote {
  user_id: string;
  conversation_id: string;
  query_id: string;
  feedback: number;
  /** The tenant the vote belongs to; empty when none could be resolved. */
  tenant_id: string;
  /** The turn's history; null when the transcript could not be read. */
  history: FeedbackHistory | null;
}

/** Where a rating is written. */
export interface FeedbackWriterPort {
  saveFeedback: (vote: FeedbackVote) => Promise<void>;
}

export interface RecordFeedbackInput {
  userId: string;
  conversationId: string;
  queryId: string;
  feedback: number;
  /** The tenant the vote belongs to; null when none could be resolved. */
  tenantId?: string | null;
  transcript: FeedbackTranscriptPort;
  votes: FeedbackWriterPort;
}

/**
 * Record a rating, keeping the turn's history with it.
 *
 * A transcript that cannot be read is not a lost rating: the rating is kept
 * without a history, and the vote says so honestly. A vote the reader could
 * not cast would be worse than a vote with nothing to compare.
 */
export async function recordFeedback(input: RecordFeedbackInput): Promise<void> {
  await input.votes.saveFeedback({
    user_id: input.userId,
    conversation_id: input.conversationId,
    query_id: input.queryId,
    feedback: input.feedback,
    tenant_id: input.tenantId ?? "",
    history: await historyOf(input),
  });
}

/**
 * The history of the turn a rating was cast on.
 *
 * Null when the transcript does not hold that turn — a rating on a turn nobody
 * can see again keeps the rating and nothing else.
 */
async function historyOf(input: RecordFeedbackInput): Promise<FeedbackHistory | null> {
  try {
    const turns = await input.transcript.loadTree(input.userId, input.conversationId);
    return historyFromTurns(turns, input.queryId);
  } catch {
    // The transcript is unreadable: the rating is still worth keeping.
    return null;
  }
}
