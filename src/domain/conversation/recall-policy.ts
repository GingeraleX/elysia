/**
 * What a recall is allowed to answer from.
 *
 * The defect this exists for: a turn asked for the packages it had just been
 * shown to be laid out as three products, and the system searched the dataset
 * instead, returning three unrelated rows. The answer was not wrong because the
 * model was careless — it was wrong because nothing told it that the conversation
 * was the source and that a missing datum had to be admitted rather than filled.
 *
 * So the policy is strict: answer from the previous turns, or say the datum is
 * not there and offer to search. Never quietly substitute a different dataset
 * for the missing answer.
 *
 * These are instructions to a model, so they are English and structural, like
 * the rest of the prompt: what the reader sees is localized, what the model
 * reads is one language.
 */

import type { Locale } from "@enviria/contracts/locale";
import type { DisplayHint } from "../brain/display-hint";
import { classifyFollowUp, type FollowUpClass } from "./follow-up";
import { vocabularyFor } from "./vocabulary";

/** The two follow-up classes a recall answers: re-interrogate, or re-present. */
export type RecallKind = Extract<FollowUpClass, "recall" | "transform">;

/**
 * Which of the two a question is.
 *
 * A turn only reaches a recall once something has already decided it leans on
 * the conversation, so anything that is not a re-presentation is a
 * re-interrogation — including a question whose markers this locale does not
 * know. The same classifier the routing uses answers it, so the two cannot
 * disagree about the same question.
 */
export function recallKindFor(query: string, locale: Locale): RecallKind {
  return classifyFollowUp(query, vocabularyFor(locale)) === "transform" ? "transform" : "recall";
}

/** What the request asked the recall to do. */
export interface RecallRequest {
  kind: RecallKind;
  /** Whether the conversation actually holds any earlier turn. */
  hasPriorTurns: boolean;
  /** The display the reader asked for, when the request named one. */
  displayHint?: DisplayHint;
}

/** Where the answer is allowed to come from. */
export interface RecallDirective {
  source: "prior-turns" | "none";
  rules: string;
}

/** The strict core, shared by every recall that has something to read. */
const STRICT_RULES = [
  "Answer ONLY from the previous turns above.",
  "Do not search, do not retrieve, and do not add facts of your own.",
  "If the previous turns do not state what was asked for, say so plainly and offer to search for it.",
  "Never substitute other items, other numbers or other documents for the missing answer.",
];

/** What a re-presentation adds: the same items, in the display that was asked for. */
function transformRules(displayHint?: DisplayHint): string[] {
  const display = displayHint ? `${displayHint} display_payload` : "display_payload";
  return [
    `Re-present the same items the previous turns already named; do not invent new ones.`,
    `Render them as a ${display} block, in the shape the instructions describe.`,
    "Keep the record identifiers the earlier payload already carries; mint none.",
    "Carry only fields the earlier answer actually stated: if a price or any other value was never given, omit that field rather than guess it.",
  ];
}

/** What a conversation with nothing in it is told instead. */
const EMPTY_RULES = [
  "There is nothing earlier in this conversation to answer from.",
  "Do not search and do not retrieve.",
  "Tell the reader there is nothing earlier to draw on, and offer to search for it.",
];

/**
 * The rules a recall's answer must follow.
 *
 * A transform is still a recall: it re-presents the same items under the same
 * strict policy, so it inherits the core rather than replacing it. An empty
 * conversation gets neither the core nor a display — there is nothing to be
 * strict about, and a payload built from nothing is exactly the defect.
 */
export function recallDirective(request: RecallRequest): RecallDirective {
  if (!request.hasPriorTurns) return { source: "none", rules: EMPTY_RULES.join("\n") };

  const rules =
    request.kind === "transform"
      ? [...STRICT_RULES, ...transformRules(request.displayHint)]
      : STRICT_RULES;
  return { source: "prior-turns", rules: rules.join("\n") };
}
