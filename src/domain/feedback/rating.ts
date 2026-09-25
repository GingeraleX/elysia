import { feedbackRatingKind } from "@enviria/contracts";

/**
 * What a vote means.
 *
 * Three votes exist in the product: a thumb down (0), a thumb up (1) and a
 * heart (2). The number travels from the reader's button to the stored row, and
 * from there to the evaluation board and to a re-run — and every reader of it
 * has to agree on what it says.
 *
 * The reading itself lives in the contracts, because the frontend reads the
 * same numbers and says the same words; what is added here is the one thing
 * the backend asks of it: whether a vote is one the answer has to answer.
 */

/**
 * Whether the vote says the answer was good.
 *
 * A thumb up and a heart are both a vote of confidence; only the thumb down
 * says the answer was wrong, and that is the one a re-run has to answer.
 */
export function ratingIsPositive(feedback: number): boolean {
  return feedbackRatingKind(feedback) !== "negative";
}
