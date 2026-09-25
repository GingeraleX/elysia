import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "visa",
  "presentera",
  "formatera",
  "transformera",
  "konvertera",
  "sätt",
  "lista",
  "sammanfatta",
  "exportera",
  "översätt",
  "generera",
  "skapa",
  "skriv",
  "ordna",
  "gör",
  "visualisera",
];

const PRONOUNS = ["dem", "det", "den", "de", "dessa", "därav", "resten"];

const BACK_REFERENCES = [
  "sa du",
  "du sa",
  "nämnde",
  "vad var",
  "ovan",
  "tidigare",
  "föregående",
  "nyss",
  "igen",
  "fortsätt",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(anyOf(PRONOUNS), anyOf(BACK_REFERENCES)),
  transform: anyOf(PRESENTATION_VERBS),
  extend: either(
    /^\s*och\b/i,
    anyOf(["också", "vad sägs om", "hur är det med", "dessutom", "samt"]),
  ),
};

export default vocabulary;
