import type { FollowUpVocabulary } from "../follow-up";
import { anyOf, either } from "./pattern";

const PRESENTATION_VERBS = [
  "impagina",
  "formatta",
  "mostra",
  "visualizza",
  "trasforma",
  "converti",
  "metti",
  "elenca",
  "riassumi",
  "organizza",
  "presenta",
  "esporta",
  "traduci",
  "genera",
  "crea",
  "fai",
  "scrivi",
  "disponi",
];

/**
 * Third-person enclitics only. `impaginali` is "lay them out" — the `-li` is what
 * points back at the previous answer. `-mi`/`-ci`/`-vi` point at the speaker, so
 * `mostrami i pacchetti` stays a fresh request.
 */
const ENCLITICS = ["li", "le", "lo", "la", "ne", "gli"];

const DEMONSTRATIVES = ["questi", "quelli", "quelle", "quello", "questa", "questo", "ciò"];

const BACK_REFERENCES = [
  "qual era",
  "quale era",
  "che mi hai detto",
  "mi hai detto",
  "hai detto",
  "come dicevi",
  "di cui sopra",
  "come sopra",
  "qui sopra",
  "di prima",
  "poco fa",
  "il precedente",
  "la precedente",
];

const vocabulary: FollowUpVocabulary = {
  reference: either(
    anyOf(DEMONSTRATIVES),
    anyOf(BACK_REFERENCES),
    anyOf(PRESENTATION_VERBS, { suffixes: ENCLITICS, suffixRequired: true }),
  ),
  transform: anyOf(PRESENTATION_VERBS, { suffixes: ENCLITICS }),
  extend: either(
    /^\s*e\b/i,
    anyOf(["inoltre", "anche", "che dire di", "quanto a", "e se", "e per"]),
  ),
};

export default vocabulary;
