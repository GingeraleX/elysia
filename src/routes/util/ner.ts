/**
 * Named-entity spans over a query string.
 *
 * A regex port of elysia/api/utils/ner.py: capitalised multi-word sequences
 * become entity spans, content nouns become noun spans, no spaCy dependency.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";

// ─────────────────────────────────────────────────────────────────────────────
// NER helpers — regex-based port of elysia/api/utils/ner.py (no spaCy dep)
// ─────────────────────────────────────────────────────────────────────────────

/** Words that are almost certainly not content nouns */
const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "from",
  "up",
  "about",
  "into",
  "through",
  "during",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "may",
  "might",
  "shall",
  "can",
  "need",
  "dare",
  "ought",
  "used",
  "i",
  "you",
  "he",
  "she",
  "it",
  "we",
  "they",
  "what",
  "which",
  "who",
  "this",
  "that",
  "these",
  "those",
  "am",
  "if",
  "as",
  "so",
  "my",
  "your",
  "his",
  "her",
  "its",
  "our",
  "their",
  "me",
  "him",
  "us",
  "them",
  "not",
  "no",
  "nor",
  "very",
  "just",
  "also",
  "more",
  "than",
  "then",
  "when",
  "where",
  "how",
  "why",
  "all",
  "each",
  "every",
  "both",
  "few",
  "more",
  "most",
  "some",
  "such",
  "only",
]);

/**
 * Lightweight NER — capitalised multi-word sequences → entity_spans
 * Content nouns (words not in stop-list, length ≥ 3) → noun_spans
 * Returns [startChar, endChar] pairs (char-offset, exclusive end — matches spaCy).
 */
function runNer(text: string): {
  entity_spans: [number, number][];
  noun_spans: [number, number][];
} {
  const entity_spans: [number, number][] = [];
  const noun_spans: [number, number][] = [];

  // Entity regex: one or more consecutive Title-Case words (ignores sentence-start caps)
  // Only flags multi-word sequences OR ALL-CAPS abbreviations (≥2 chars)
  const entityRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+|[A-Z]{2,})\b/g;
  let m: RegExpExecArray | null;
  while ((m = entityRe.exec(text)) !== null) {
    entity_spans.push([m.index, m.index + m[0].length]);
  }

  // Noun heuristic: words ≥3 chars not in stop list, any case
  const wordRe = /\b([a-zA-Z]{3,})\b/g;
  while ((m = wordRe.exec(text)) !== null) {
    const word = m[1].toLowerCase();
    if (!STOP_WORDS.has(word)) {
      noun_spans.push([m.index, m.index + m[1].length]);
    }
  }

  return { entity_spans, noun_spans };
}

export default function createUtilNerRoutes(app: DecoratedApp) {
  return (
    app
      // NER — lightweight regex port of elysia/api/utils/ner.py
      // Returns char-offset spans for named entities and content nouns
      .post(
        "/util/ner",
        ({ body }) => {
          try {
            const { text } = body as { text: string };
            const { entity_spans, noun_spans } = runNer(text ?? "");
            return { text, entity_spans, noun_spans, error: "" };
          } catch (error) {
            return { text: "", entity_spans: [], noun_spans: [], error: String(error) };
          }
        },
        {
          body: t.Object({ text: t.String() }),
        },
      )
  );
}
