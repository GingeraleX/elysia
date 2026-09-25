import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "muestra",
  "muéstra",
  "mostra",
  "presenta",
  "formatea",
  "transforma",
  "convierte",
  "pon",
  "lista",
  "resume",
  "exporta",
  "traduce",
  "genera",
  "crea",
  "escribe",
  "organiza",
  "haz",
  "visualiza",
];

/** Attached to the imperative: `muéstralos` is "show them". */
const ENCLITICS = ["los", "las", "lo", "la", "le", "les", "me", "nos", "os"];

const DEMONSTRATIVES = [
  "estos",
  "estas",
  "esos",
  "esas",
  "aquellos",
  "aquellas",
  "esto",
  "eso",
  "aquello",
];

const BACK_REFERENCES = [
  "dijiste",
  "has dicho",
  "mencionaste",
  "cuál era",
  "cual era",
  "anterior",
  "arriba",
  "antes",
  "último",
  "última",
  "otra vez",
  "continúa",
  "sigue",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(
    anyOf(DEMONSTRATIVES),
    anyOf(BACK_REFERENCES),
    anyOf(PRESENTATION_VERBS, { suffixes: ENCLITICS, suffixRequired: true }),
  ),
  transform: anyOf(PRESENTATION_VERBS, { suffixes: ENCLITICS }),
  extend: either(
    /^\s*¿?\s*y\b/i,
    anyOf(["también", "además", "qué hay de", "que hay de", "y para", "y si"]),
  ),
};

export default vocabulary;
