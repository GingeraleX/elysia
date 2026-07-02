/**
 * Which earlier turns a recall is allowed to read.
 *
 * A recall answers from what the conversation already said, so the turns it
 * reads are the answer. The reader's ratings are the only signal the product has
 * about which of its own answers were worth anything, and they decide what
 * survives when the prompt cannot carry everything.
 *
 * The rule is demote-with-marker: a downvoted answer loses its place before a
 * valued one does, but it never loses its existence — a reader asking "what did
 * you say about X?" must still be told what was said, marked as rejected, or the
 * product is amnesic about its own mistakes.
 */

import { feedbackRatingKind, type FeedbackRatingKind } from "@enviria/contracts";
import type { PriorTurn } from "./prior-turn";

/**
 * How many earlier turns a recall reads at most.
 *
 * Eight turns is roughly one page of prompt. Unlike a reflection, a recall has
 * no retrieved evidence to spend the rest of the window on, so the turns are the
 * whole of what the answer model is given.
 */
export const RECALL_MAX_TURNS = 8;

/** One earlier turn, with the rating cast on it if there was one. */
export interface RecalledTurn {
  turn: PriorTurn;
  /** Absent when nobody rated the turn: no vote is not a negative vote. */
  feedback?: number;
}

/**
 * How much a turn is worth keeping.
 *
 * A heart outranks a thumb up, a thumb up outranks silence, and silence outranks
 * a thumb down. An unknown number is read as negative by the contracts, so a
 * rating this build cannot interpret is never honoured as a compliment.
 */
const KEEP_ORDER: Record<FeedbackRatingKind, number> = {
  negative: 0,
  positive: 2,
  superpositive: 3,
};
const UNRATED_ORDER = 1;

function keepOrder(feedback: number | undefined): number {
  if (feedback === undefined) return UNRATED_ORDER;
  return KEEP_ORDER[feedbackRatingKind(feedback)];
}

/**
 * The turns a recall reads, in the order they happened.
 *
 * Ranking decides what survives, never what order it is read in: a conversation
 * read out of order is a conversation the answer model misreads. So the turns
 * are dropped lowest-worth first — oldest first among equals, since the turn
 * just before this one is worth more than an ancient one — and the survivors are
 * returned as the conversation had them.
 */
export function rankForRecall(
  priors: readonly PriorTurn[],
  votes: Readonly<Record<string, number>>,
  limit: number = RECALL_MAX_TURNS,
): RecalledTurn[] {
  const entries: RecalledTurn[] = priors.map((turn) => {
    const feedback = votes[turn.queryId];
    return feedback === undefined ? { turn } : { turn, feedback };
  });

  const room = Math.max(0, limit);
  if (entries.length <= room) return entries;

  const byWorth = entries.map((_entry, index) => index);
  byWorth.sort(
    (a, b) => keepOrder(entries[a]?.feedback) - keepOrder(entries[b]?.feedback) || a - b,
  );

  const dropped = new Set(byWorth.slice(0, entries.length - room));
  return entries.filter((_entry, index) => !dropped.has(index));
}
