/**
 * Compiles the declarative word lists in each locale file into patterns.
 *
 * The lists stay readable — a translator adds a word, not a regex — and the
 * escaping, boundary and suffix rules live here once instead of ten times.
 */

const METACHARACTERS = /[.*+?^${}()|[\]\\]/g;

function escape(word: string): string {
  return word.replace(METACHARACTERS, "\\$&");
}

export interface PatternOptions {
  /**
   * Wrap the alternatives in `\b`. On by default; scripts that do not separate
   * words with spaces (Japanese, Chinese) must turn it off, because `\b` never
   * matches between two CJK characters.
   */
  boundaries?: boolean;
  /** Endings a verb may carry, e.g. the Italian enclitics in `impaginali`. */
  suffixes?: readonly string[];
  /** Require one of the suffixes rather than allowing it — the ending *is* the reference. */
  suffixRequired?: boolean;
}

/** A case-insensitive alternation of `words`, with optional shared suffixes. */
export function anyOf(words: readonly string[], options: PatternOptions = {}): RegExp {
  const { boundaries = true, suffixes, suffixRequired = false } = options;
  const alternatives = words.map(escape).join("|");
  const ending = suffixes?.length
    ? `(?:${suffixes.map(escape).join("|")})${suffixRequired ? "" : "?"}`
    : "";
  const body = `(?:${alternatives})${ending}`;
  return new RegExp(boundaries ? `\\b${body}\\b` : body, "i");
}

/** A pattern matching any of the given patterns. */
export function either(...patterns: RegExp[]): RegExp {
  return new RegExp(patterns.map((pattern) => `(?:${pattern.source})`).join("|"), "i");
}
