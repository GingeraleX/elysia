/**
 * Reading a list of questions out of a model's answer.
 *
 * The suggestion and starter calls ask for a short numbered list, but a model
 * that ignores the contract answers with a reasoning preamble first ("**Analyze
 * the Request:**", "* Input: …", "* Knowledge base …"). Taking the first few
 * non-empty lines serves that preamble to the reader as if it were a question.
 *
 * A real question ends in a question mark; a reasoning bullet ends in a period,
 * a colon or a parenthesis. Keeping only lines that end in "?" is what separates
 * the two, so the same parser serves follow-ups and starters and neither can
 * leak a chain of thought into the UI.
 */

/** A line long enough to be a question and actually shaped like one. */
function isQuestion(line: string): boolean {
  return line.length > 8 && line.endsWith("?");
}

/** Strip a leading bullet / number and any wrapping quotes from one line. */
function cleanLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
    .replace(/^["'“”]|["'“”]$/g, "")
    .trim();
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
  const text = raw.replace(/```(?:json)?/gi, "").trim();

  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .filter(isQuestion);
      }
    } catch {
      /* fall through to line parsing */
    }
  }

  return text
    .split(/\n+/)
    .map(cleanLine)
    .filter(isQuestion);
}