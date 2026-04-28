/**
 * Which branch a file's declared MIME type selects.
 *
 * Three predicates, and the third is the interesting one: anything that is not
 * text-ish and not visual is still attempted, as a best-effort decode. Keeping the
 * classification here means the dispatcher reads as three cases rather than as a
 * list of string literals, and a new MIME argument is a one-line change.
 */

/**
 * MIME types whose bytes are already text.
 *
 * JSON Lines ships as `application/x-ndjson` (or `application/jsonl`), and it used
 * to match nothing — the file was silently dropped after preprocessing and
 * produced zero records.
 */
export function isTextualMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/x-ndjson" ||
    mimeType === "application/jsonl" ||
    mimeType === "application/json-lines"
  );
}

/**
 * MIME types a vision model can take.
 *
 * PDFs are included because the vision branch is where the PDF redirect lives: a
 * PDF that reaches the local extractor without a text layer is sent to the text
 * fallback there, never to a llama-server vision slot (which accepts image/* only).
 */
export function isVisualMime(mimeType: string): boolean {
  return mimeType.startsWith("image/") || mimeType === "application/pdf";
}
