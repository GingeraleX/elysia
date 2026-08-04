/**
 * Reading a list of suggestions out of a model's answer.
 *
 * The suggestion and starter calls ask for a short numbered list, but a model
 * that ignores the contract answers with a reasoning preamble first ("**Analyze
 * the Request:**", "* Input: …", "* Knowledge base …"). Taking the first few
 * non-empty lines serves that preamble to the reader as if it were a suggestion.
 *
 * Starters are questions, so `parseQuestionList` keeps only lines that end in
 * "?" — a reasoning bullet ends in a period, a colon or a parenthesis. Follow-ups
 * are the user's own next message: a command ("Crea una task…") or a question,
 * so `parseSuggestionList` also keeps numbered lines that are not questions.
 * Numbering is the contract's shape and the preamble's absence: reasoning
 * arrives as headings and bullets, never as the numbered list itself.
 */

/** A line long enough to be a question and actually shaped like one. */
function isQuestion(line: string): boolean {
  return line.length > 8 && line.endsWith("?");
}

const NUMBERED = /^\s*\d+[.)]\s*/;

/** Strip a leading bullet / number and any wrapping quotes from one line. */
function cleanLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
    .replace(/^["'“”]|["'“”]$/g, "")
    .trim();
}

function stripFences(raw: string): string {
  return raw.replace(/```(?:json)?/gi, "").trim();
}

/** The strings of a JSON array answer, or null when the answer is not one. */
function jsonArrayLines(text: string): string[] | null {
  if (!text.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((value) => (typeof value === "string" ? value.trim() : ""));
    }
  } catch {
    /* fall through to line parsing */
  }
  return null;
}

/**
 * The questions in a model answer, in order, without numbering or bullets.
 *
 * Accepts a JSON array or a numbered / bulleted list; a code fence around either
 * is ignored. Anything that is not a question — reasoning headings, analysis
 * bullets, prose — is dropped, so a chatty model cannot pad the list with its
 * chain of thought.
 */
export function parseQuestionList(raw: string): string[] {
  if (!raw) return [];
  const text = stripFences(raw);

  const json = jsonArrayLines(text);
  if (json) return json.filter(isQuestion);

  return text
    .split(/\n+/)
    .map(cleanLine)
    .filter(isQuestion);
}

/** A question, or a numbered command: the two shapes a follow-up may take. */
function isSuggestion(line: string, numbered: boolean): boolean {
  if (line.length <= 8 || line.endsWith(":")) return false;
  return line.endsWith("?") || numbered;
}

/**
 * The follow-up suggestions in a model answer, in order: numbered commands and
 * questions alike, without numbering or bullets.
 *
 * An unnumbered line still has to end in "?" — a period-ended prose bullet is
 * indistinguishable from a reasoning preamble, so it is dropped rather than
 * served to the reader as a command.
 */
export function parseSuggestionList(raw: string): string[] {
  if (!raw) return [];
  const text = stripFences(raw);

  const json = jsonArrayLines(text);
  if (json) return json.filter((line) => isSuggestion(line, true));

  return text
    .split(/\n+/)
    .map((line) => ({ line: cleanLine(line), numbered: NUMBERED.test(line) }))
    .filter(({ line, numbered }) => isSuggestion(line, numbered))
    .map(({ line }) => line);
}