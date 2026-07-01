/**
 * The prompt of a re-run: what the model reads when a turn is run again.
 *
 * A re-run that did not tell the model anything would be the same question asked
 * twice: the model has no way to know that the previous answer was wanted kept,
 * or was wanted corrected. So the rating reaches the prompt, and it reaches it
 * in the reader's own language.
 *
 * An ordinary turn must say nothing about any of this: the prompt of a turn
 * that is not a re-run is unchanged, byte for byte.
 */
import { describe, expect, it } from "bun:test";
import {
  FEEDBACK_PREVIOUS_ANSWER_CHARS,
  feedbackReplaySection,
} from "../../src/application/chat/pipeline/feedback-replay";
import { getMessages } from "../../src/domain/locales";

const messages = getMessages("en");

describe("the prompt of a re-run", () => {
  it("says nothing about a re-run on an ordinary turn", () => {
    expect(feedbackReplaySection(undefined, messages)).toBe("");
  });

  it("asks the model to answer again with the rating applied", () => {
    const section = feedbackReplaySection(
      { query_id: "q-1", feedback: 0, previous_answer: "The first answer." },
      messages,
    );

    expect(section).toContain("### READER FEEDBACK");
    expect(section).toContain(messages.chat.feedbackReplayedNegative);
    // The answer the reader rated is in the prompt: the model has to see what it
    // is being asked to improve on.
    expect(section).toContain("The first answer.");
  });

  it("asks the model to keep what was right when the rating was positive", () => {
    const section = feedbackReplaySection(
      { query_id: "q-1", feedback: 1, previous_answer: "The first answer." },
      messages,
    );

    expect(section).toContain(messages.chat.feedbackReplayedPositive);
    expect(section).not.toContain(messages.chat.feedbackReplayedNegative);
  });

  it("says the same to the model for a very positive rating", () => {
    const section = feedbackReplaySection(
      { query_id: "q-1", feedback: 2, previous_answer: "The first answer." },
      messages,
    );

    expect(section).toContain(messages.chat.feedbackReplayedPositive);
  });

  it("clips the previous answer it carries", () => {
    const long = "x".repeat(FEEDBACK_PREVIOUS_ANSWER_CHARS + 500);
    const section = feedbackReplaySection(
      { query_id: "q-1", feedback: 0, previous_answer: long },
      messages,
    );

    expect(section).toContain("x".repeat(FEEDBACK_PREVIOUS_ANSWER_CHARS));
    expect(section).not.toContain("x".repeat(FEEDBACK_PREVIOUS_ANSWER_CHARS + 1));
  });

  it("says what happened even when the previous answer is empty", () => {
    // A rating kept without an answer still has to reach the model: the rating
    // is the fact, and the answer is only the context.
    const section = feedbackReplaySection({ query_id: "q-1", feedback: 0 }, messages);

    expect(section).toContain(messages.chat.feedbackReplayedNegative);
    expect(section).not.toContain("The answer the reader rated:");
  });
});
