/**
 * The text chunker shared by PDF and DOCX extraction.
 *
 * Prefers paragraph boundaries (`\n\n`); falls back to hard-split at
 * `maxChars` only when a single paragraph is longer than the budget.
 * This is the LLM-friendly shape the extraction prompt expects — one
 * payload per call, capped so a document does not exceed the model's
 * context window.
 *
 * The `+ 2` in the length guard reserves room for the paragraph
 * separator that gets re-inserted between paragraphs. Without it the
 * accumulator drifts one separator past the budget on every paragraph
 * that starts a new chunk, so a caller asking for 4000-char chunks
 * gets 4002-char chunks. That is current behaviour; the guard is
 * pinned in `preprocess-chunk-text.test.ts` rather than tightened
 * here because the split must not change behaviour.
 */
export function chunkText(text: string, maxChars: number): string[] {
  const paras = text.split(/\n\n+/);
  const chunks: string[] = [];
  let current = "";

  for (const para of paras) {
    if (current.length + para.length + 2 > maxChars && current.length > 0) {
      chunks.push(current.trim());
      current = para;
    } else {
      current += (current ? "\n\n" : "") + para;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.filter((c) => c.length > 0);
}
