import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "montr",
  "affich",
  "présent",
  "format",
  "transform",
  "convert",
  "list",
  "résum",
  "export",
  "traduis",
  "génér",
  "cré",
  "écri",
  "organis",
  "visualis",
  "mets",
  "mettez",
  "mettre",
  "fais",
  "faites",
  "faire",
];

const VERB_ENDINGS = ["e", "er", "ez", "is", "ir", "issez", "s"];

/**
 * French attaches object pronouns to an imperative with a hyphen: `montre-les`.
 * The bare `les` is also the plural definite article, so `liste les contrats`
 * must not read as a reference — only the hyphenated form does.
 */
const ENCLITICS = ["-les", "-le", "-la", "-moi", "-nous", "-vous", "-en", "-y"];

const DEMONSTRATIVES = ["ceux", "celles", "cela", "ceci", "ça", "ce", "cette"];

const BACK_REFERENCES = [
  "as-tu dit",
  "tu as dit",
  "dit",
  "quel était",
  "quelle était",
  "ci-dessus",
  "précédent",
  "précédente",
  "avant",
  "dernier",
  "dernière",
  "encore",
  "continue",
  "davantage",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(anyOf(ENCLITICS), anyOf(DEMONSTRATIVES), anyOf(BACK_REFERENCES)),
  transform: anyOf(PRESENTATION_VERBS, { suffixes: VERB_ENDINGS }),
  extend: either(
    /^\s*et\b/i,
    anyOf(["aussi", "qu'en est-il", "également", "de plus", "et pour", "et si"]),
  ),
};

export default vocabulary;
