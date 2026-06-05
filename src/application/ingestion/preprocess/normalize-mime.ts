/**
 * The MIME type guesser.
 *
 * Used when the frontend sends an unknown or empty MIME type. Bun's
 * `File` reports `text/plain;charset=utf-8`, so `normalizeMime` is the
 * ONLY place that decides whether a payload is dispatched as a PDF,
 * a DOCX or a spreadsheet — a wrong answer here silently falls through
 * to the pass-through branch and the raw bytes reach the LLM.
 *
 * The table is intentionally a small subset: anything the browser
 * already declares keeps its own MIME and only the ambiguous
 * `application/octet-stream` (or an empty value) is inferred from the
 * file extension.
 */
export const EXT_TO_MIME: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function normalizeMime(mime: string, filename: string): string {
  if (mime && mime !== "application/octet-stream") return mime;
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}
