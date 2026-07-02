import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "toon",
  "laat",
  "presenteer",
  "formateer",
  "transformeer",
  "converteer",
  "zet",
  "lijst",
  "vat",
  "exporteer",
  "vertaal",
  "genereer",
  "maak",
  "schrijf",
  "orden",
  "visualiseer",
];

const PRONOUNS = ["ze", "het", "dit", "dat", "deze", "die", "ervan", "daarmee", "de rest"];

const BACK_REFERENCES = [
  "zei je",
  "je zei",
  "gezegd",
  "noemde",
  "wat was",
  "hierboven",
  "eerder",
  "vorige",
  "vorig",
  "daarnet",
  "opnieuw",
  "verder",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(anyOf(PRONOUNS), anyOf(BACK_REFERENCES)),
  transform: anyOf(PRESENTATION_VERBS),
  extend: either(
    /^\s*en\b/i,
    anyOf(["ook", "wat dacht je van", "hoe zit het met", "daarnaast", "bovendien"]),
  ),
};

export default vocabulary;
