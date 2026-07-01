import type { FeedbackReplay } from "../../domain/feedback/replay";
import type { TurnRunner } from "../chat/chat-turn-port";
import type { StoredVote } from "../../infrastructure/weaviate/feedback";

/**
 * Re-running a turn with the reader's rating applied.
 *
 * The ADR this implements says three things, and each of them is a rule here:
 *
 *   - the rating is kept **with** the turn it was cast on, so there is
 *     something to replay (`record.ts`);
 *   - the replay is a **second turn**: the answer the reader already saw is
 *     not rewritten, and the two are told apart in the trace;
 *   - the replay is **on demand** and **tenant-scoped**: nobody re-runs a turn
 *     by accident, and nobody re-runs a turn that belongs to another tenant.
 *
 * A deleted conversation adds a fourth: the history a vote kept is the whole
 * answer, so the conversation must still exist before any of it is read back.
 */

/** Where a vote is read from. */
export interface FeedbackReaderPort {
  /**
   * The vote cast on a turn, with the history it kept.
   *
   * Null when nobody voted on that turn: a replay of a vote that was never
   * cast is not a replay.
   */
  loadFeedback: (params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
  }) => Promise<StoredVote | null>;
}

/**
 * Whether the conversation a vote was cast on is still there.
 *
 * Asked by conversation id, not by reader: a vote can be filed under a second
 * identity — a guest asks, then signs in in the same browser and rates — so the
 * reader replaying it is not necessarily the reader who asked the question.
 */
export interface ConversationExistencePort {
  conversationExists(conversationId: string): Promise<boolean>;
}

/**
 * Why a replay did not happen.
 *
 * A reason rather than a message: the caller maps it to whatever the
 * transport answers with, and the message would be a second copy of the same
 * decision.
 */
export type ReplayRefusal =
  /** Nobody voted on that turn. */
  | "not-found"
  /** The vote belongs to another tenant. */
  | "forbidden"
  /** The conversation was deleted; its history must not be read back. */
  | "conversation-gone"
  /** The vote kept no history, so there is nothing to replay. */
  | "no-history"
  /** The turn did not reach an answer. */
  | "not-completed";

export type ReplayOutcome =
  | {
      ok: true;
      /** The id of the turn the re-run produced. */
      queryId: string;
      /** The answer the re-run produced. */
      answer: string;
    }
  | { ok: false; reason: ReplayRefusal };

export interface ReplayTurnInput {
  userId: string;
  conversationId: string;
  /** The turn that was rated. */
  queryId: string;
  /** The tenant the caller acts in. */
  tenantId: string;
  /** The interface language, as the caller resolved it. */
  locale: string;
  votes: FeedbackReaderPort;
  conversations: ConversationExistencePort;
  runTurn: TurnRunner;
}

/**
 * Re-run a rated turn, with the rating applied.
 *
 * The vote is read, checked against the caller's tenant, and the turn is run
 * again as a **new** turn: the original answer stays exactly as the reader saw
 * it, and the re-run is filed beside it with a marker saying which turn it
 * re-runs and with what rating.
 */
export async function replayTurn(input: ReplayTurnInput): Promise<ReplayOutcome> {
  const vote = await input.votes.loadFeedback({
    user_id: input.userId,
    conversation_id: input.conversationId,
    query_id: input.queryId,
  });
  if (!vote) return { ok: false, reason: "not-found" };

  // A vote belongs to a tenant. The check is here, in the application, rather
  // than in the store: the store can only say whose vote it read, and only the
  // caller knows which tenant is asking.
  if (vote.tenant_id !== input.tenantId) return { ok: false, reason: "forbidden" };

  // Deleting a conversation clears its votes, but a vote filed under a second
  // identity survives that delete — and its history is the whole answer. The
  // conversation itself is the authority on whether any of it may be read back.
  if (!(await input.conversations.conversationExists(input.conversationId))) {
    return { ok: false, reason: "conversation-gone" };
  }

  const history = vote.history;
  if (!history) return { ok: false, reason: "no-history" };

  const replay: FeedbackReplay = {
    query_id: input.queryId,
    feedback: vote.feedback,
    previous_answer: history.answer,
  };
  // A fresh id: the re-run is a second turn, and a second turn that shared the
  // first one's id could not be told from it in the transcript.
  const queryId = crypto.randomUUID();
  const outcome = await input.runTurn({
    userId: input.userId,
    conversationId: input.conversationId,
    queryId,
    query: history.query,
    collections: history.collections ?? [],
    locale: input.locale,
    replay,
  });
  if (!outcome.completed) return { ok: false, reason: "not-completed" };
  return { ok: true, queryId, answer: outcome.answer ?? "" };
}
