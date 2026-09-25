import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "mostre",
  "mostra",
  "apresente",
  "formate",
  "transforme",
  "converta",
  "ponha",
  "liste",
  "resuma",
  "exporte",
  "traduza",
  "gere",
  "crie",
  "escreva",
  "organize",
  "faça",
  "visualize",
];

/** Portuguese hyphenates the clitic: `mostre-os`. The bare `os` is an article. */
const ENCLITICS = ["-os", "-as", "-o", "-a", "-me", "-nos", "-lhes", "-lo", "-la", "-los", "-las"];

const DEMONSTRATIVES = [
  "esses",
  "essas",
  "estes",
  "estas",
  "aqueles",
  "aquelas",
  "isso",
  "isto",
  "aquilo",
];

const BACK_REFERENCES = [
  "você disse",
  "disse",
  "mencionou",
  "qual era",
  "anterior",
  "acima",
  "antes",
  "último",
  "última",
  "de novo",
  "continue",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(anyOf(ENCLITICS), anyOf(DEMONSTRATIVES), anyOf(BACK_REFERENCES)),
  transform: anyOf(PRESENTATION_VERBS),
  extend: either(/^\s*e\b/i, anyOf(["também", "além disso", "e quanto a", "e se", "e para"])),
};

export default vocabulary;
