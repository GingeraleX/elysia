import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

/** Verb stems; the endings cover the imperative and the infinitive. */
const PRESENTATION_VERBS = [
  "zeig",
  "stell",
  "darstell",
  "formatier",
  "verwandl",
  "wandl",
  "mach",
  "erstell",
  "list",
  "fass",
  "exportier",
  "übersetz",
  "generier",
  "schreib",
  "ordn",
  "präsentier",
  "visualisier",
];

const VERB_ENDINGS = ["e", "en"];

const PRONOUNS = ["sie", "es", "das", "diese", "dieser", "dieses", "davon", "damit", "jene"];

const BACK_REFERENCES = [
  "gesagt",
  "hast du gesagt",
  "erwähnt",
  "was war",
  "oben",
  "vorher",
  "zuvor",
  "vorhin",
  "gerade",
  "letzte",
  "letzten",
  "nochmal",
  "weiter",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(anyOf(PRONOUNS), anyOf(BACK_REFERENCES)),
  transform: anyOf(PRESENTATION_VERBS, { suffixes: VERB_ENDINGS }),
  extend: either(
    /^\s*und\b/i,
    anyOf(["auch", "was ist mit", "wie sieht es mit", "außerdem", "zusätzlich"]),
  ),
};

export default vocabulary;
