import type { TurnReplay } from "@enviria/contracts";

/**
 * A turn that re-runs another turn with a rating applied.
 *
 * The trace carries the marker — which turn this is, and with what rating —
 * and the prompt carries the answer the reader rated, so the model knows what
 * it is being asked to do better. The marker is a fact and is persisted; the
 * previous answer is context, and it is bounded where it enters the prompt.
 */
export interface FeedbackReplay extends TurnReplay {
  /**
   * The answer the reader rated.
   *
   * Absent when the vote kept no history: a re-run without the previous answer
   * cannot improve on it, and pretending otherwise would send the model off to
   * answer a question it has already answered.
   */
  previous_answer?: string;
}
