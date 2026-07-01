import type { FeedbackReplay } from "../../../domain/feedback/replay";
import { ratingIsPositive } from "../../../domain/feedback/rating";
import type { Messages } from "../../../domain/locales/types";

/**
 * feedback-replay.ts — one place that says what a rating asks of the answer.
 *
 * A re-run is a turn that answers the question again, with the reader's rating
 * in front of it. Without that, a re-run is just the same question asked
 * twice: the model has no way to know that the previous answer was wanted
 * kept, or was wanted corrected.
 *
 * The sentence is built here, once, and it is the reader's own language: the
 * model reads a structural heading and a localized instruction inside it, the
 * same way the failure section does.
 */

/**
 * How much of the previous answer the re-run's prompt carries.
 *
 * The previous answer is the tenant's own text and can be as long as an
 * answer; two thousand characters is enough for the model to see what it is
 * improving on, and the prompt is not allowed to grow without bound.
 */
export const FEEDBACK_PREVIOUS_ANSWER_CHARS = 2000;

/**
 * The section the model reads when a turn re-runs a rated answer.
 *
 * Empty for an ordinary turn: a turn that is not a re-run says nothing about
 * one, so the prompt of an ordinary turn is unchanged.
 */
export function feedbackReplaySection(
  replay: FeedbackReplay | undefined,
  messages: Messages,
): string {
  if (!replay) return "";
  const sentence = ratingIsPositive(replay.feedback)
    ? messages.chat.feedbackReplayedPositive
    : messages.chat.feedbackReplayedNegative;
  const previous = replay.previous_answer?.slice(0, FEEDBACK_PREVIOUS_ANSWER_CHARS) ?? "";
  return [
    "### READER FEEDBACK",
    "This turn answers the question again, with the reader's rating of the previous answer applied. Answer it again, taking the rating into account.",
    "",
    `- ${sentence}`,
    ...(previous ? ["", "The answer the reader rated:", previous] : []),
  ].join("\n");
}
