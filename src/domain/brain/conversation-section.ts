/**
 * The previous turns, as the answer model reads them.
 *
 * A recalled answer is a derived artifact, not evidence. The product promises
 * answers supported by document, page and date; an earlier answer is none of
 * those — it is something this assistant asserted, which may itself have been
 * wrong. So the section labels the turns as assertions, carries forward the
 * documents each one named, and mints no provenance of its own.
 *
 * The answer is carried whole, fenced payload blocks included: a re-presentation
 * re-renders the items the reader was already shown, and identifiers invented on
 * the way would point at records nobody retrieved.
 */

import { feedbackRatingKind } from "@enviria/contracts";
import type { RecalledTurn } from "../conversation/recall-ranking";
import type { RecallDirective } from "../conversation/recall-policy";
import { trimTurnContent, TURN_CONTENT_BUDGET } from "../conversation/turn-content";

const HEADING = "### PREVIOUS TURNS";

const PROVENANCE_NOTE =
  "These are this assistant's own earlier assertions, not retrieved evidence. " +
  "They can themselves be wrong; the documents named under each turn are the evidence.";

/**
 * What the reader thought of an answer, in the model's words.
 *
 * A rejected answer is carried, not hidden: the model has to know it was
 * rejected so it corrects it instead of repeating it. An unrated answer says
 * nothing at all — silence is not a verdict.
 */
function readerMark(feedback: number | undefined): string {
  if (feedback === undefined) return "";
  switch (feedbackRatingKind(feedback)) {
    case "superpositive":
      return "The reader especially valued this answer.";
    case "positive":
      return "The reader found this answer helpful.";
    case "negative":
      return "The reader marked this answer unhelpful — correct it rather than repeat it.";
  }
}

function turnBlock(entry: RecalledTurn, position: number): string {
  const { turn } = entry;
  const mark = readerMark(entry.feedback);
  return [
    `Turn ${position}`,
    `Reader asked: ${turn.query}`,
    `Answer given: ${trimTurnContent(turn.answer, TURN_CONTENT_BUDGET)}`,
    `Documents: ${turn.sources.length > 0 ? turn.sources.join(", ") : "no sources recorded"}`,
    ...(mark ? [mark] : []),
  ].join("\n");
}

/**
 * The section a recall's prompt carries.
 *
 * The turns come first in the order they happened, and the rules come last: what
 * the answer must follow is the last thing the model reads before it answers.
 * With nothing to recall the rules are the whole section — a heading over an
 * empty list would invite the model to fill it.
 */
export function conversationSection(
  turns: readonly RecalledTurn[],
  directive: RecallDirective,
): string {
  if (turns.length === 0) return directive.rules;

  const blocks = turns.map((entry, index) => turnBlock(entry, index + 1));
  return [HEADING, PROVENANCE_NOTE, "", blocks.join("\n\n"), "", directive.rules].join("\n");
}
