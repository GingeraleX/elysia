import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "show",
  "display",
  "render",
  "format",
  "reformat",
  "turn",
  "convert",
  "make",
  "present",
  "arrange",
  "organize",
  "organise",
  "export",
  "translate",
  "generate",
  "create",
  "write",
  "list",
  "summarize",
  "summarise",
  "put",
  "lay",
];

const PRONOUNS = [
  "it",
  "them",
  "they",
  "this",
  "that",
  "these",
  "those",
  "the others",
  "the other",
  "the rest",
];

const BACK_REFERENCES = [
  "you said",
  "you mentioned",
  "did you say",
  "what was",
  "above",
  "earlier",
  "previous",
  "previously",
  "before",
  "last",
  "again",
  "continue",
  "more",
  "follow up",
  "follow-up",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(anyOf(PRONOUNS), anyOf(BACK_REFERENCES)),
  transform: anyOf(PRESENTATION_VERBS),
  extend: either(/^\s*and\b/i, anyOf(["also", "what about", "how about", "additionally", "plus"])),
};

export default vocabulary;
