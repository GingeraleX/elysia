/**
 * Which prior turns a recall reads, and in what order.
 *
 * The reader's ratings are the only signal the product has about which of its
 * own answers were worth anything. A recall that ignored them would repeat the
 * answer the reader already rejected; a recall that dropped them would be
 * amnesic when the reader asks "what did you say about X?".
 *
 * So the rule is demote-with-marker: a negative vote costs a turn its place when
 * the budget bites, and never costs it its existence.
 */
import { describe, expect, it } from "bun:test";
import type { PriorTurn } from "../../src/domain/conversation/prior-turn";
import { rankForRecall } from "../../src/domain/conversation/recall-ranking";

function turn(queryId: string, query: string): PriorTurn {
  return { queryId, query, answer: `answer to ${query}`, sources: [] };
}

const FIRST = turn("q1", "the packages");
const SECOND = turn("q2", "the prices");
const THIRD = turn("q3", "the terms");

describe("rankForRecall", () => {
  it("carries the reader's rating with the turn it was cast on", () => {
    const ranked = rankForRecall([FIRST, SECOND], { q1: 2, q2: 0 });

    expect(ranked.map((entry) => entry.feedback)).toEqual([2, 0]);
  });

  it("leaves an unrated turn unrated rather than guessing a vote", () => {
    const ranked = rankForRecall([FIRST], {});

    expect(ranked[0]?.feedback).toBeUndefined();
  });

  it("keeps the conversation's order when the budget does not bite", () => {
    const ranked = rankForRecall([FIRST, SECOND, THIRD], { q1: 0, q3: 2 });

    // Ranking decides what survives, not what order it is read in: a
    // conversation read out of order is a conversation the model misreads.
    expect(ranked.map((entry) => entry.turn.queryId)).toEqual(["q1", "q2", "q3"]);
  });

  it("drops the downvoted turn first when the budget bites", () => {
    const ranked = rankForRecall([FIRST, SECOND, THIRD], { q1: 0, q2: 1, q3: 2 }, 2);

    expect(ranked.map((entry) => entry.turn.queryId)).toEqual(["q2", "q3"]);
  });

  it("prefers a heart to a thumb up, and a thumb up to no vote", () => {
    const ranked = rankForRecall([FIRST, SECOND, THIRD], { q1: 1, q3: 2 }, 2);

    expect(ranked.map((entry) => entry.turn.queryId)).toEqual(["q1", "q3"]);
  });

  it("keeps a downvoted turn when there is room for it", () => {
    const ranked = rankForRecall([FIRST, SECOND], { q1: 0 });

    expect(ranked.map((entry) => entry.turn.queryId)).toEqual(["q1", "q2"]);
    expect(ranked[0]?.feedback).toBe(0);
  });

  it("reads a rating this build does not know as negative, never as a compliment", () => {
    const ranked = rankForRecall([FIRST, SECOND, THIRD], { q1: 7, q3: 2 }, 2);

    expect(ranked.map((entry) => entry.turn.queryId)).toEqual(["q2", "q3"]);
  });

  it("answers with nothing when nothing was said before", () => {
    expect(rankForRecall([], {})).toEqual([]);
  });
});
