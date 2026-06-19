/**
 * FilePreprocessor — server-side file decoding for all supported formats.
 *
 * Runs BEFORE the IngestionEngine extraction loop in the WS handler.
 * Converts each raw file payload into one or more text/image payloads
 * that `IngestionEngine.extractPage()` already knows how to handle.
 *
 * All libraries run in Bun/Node — zero webpack, zero browser dependencies.
 *
 * Supported conversions:
 *   application/pdf  (text layer)  → text/plain chunks   (pdf-parse)
 *   application/pdf  (image-only)  → image/jpeg pages    (pdftoppm, Linux)
 *   application/pdf                → pass-through as application/pdf  (cloud Gemini)
 *   .docx                          → text/plain          (mammoth)
 *   .xlsx / .xls                   → text/csv per sheet  (xlsx)
 *   image/*, text/*, json, csv     → pass-through unchanged
 *
 * The per-format extractors, the chunker, the pdftoppm bridge and the
 * MIME guesser live in `./preprocess/*`. This file only decides which
 * branch a payload takes; the split is verbatim, so a change to a
 * branch is a change to that module and never to this dispatcher.
 *
 * Re-exports `RawFilePayload`, `normalizeMime` and `EXT_TO_MIME` for
 * the four existing consumers (`ws/process-collection/pipeline/{files,
 * context-detect,extract-pages}.ts` and `ws/process-collection/
 * ingestion.ts`); the rename pass will switch them to the direct
 * module addresses in its own checkpoint.
 */
import { plog, fmtBytes, b64Bytes } from "../../shared/pipeline-logger";
import { extractDocx } from "./preprocess/extract-docx";
import { extractPdf } from "./preprocess/extract-pdf";
import { extractXlsx } from "./preprocess/extract-xlsx";
import { EXT_TO_MIME, normalizeMime } from "./preprocess/normalize-mime";
import type { RawFilePayload } from "./preprocess/types";

export { EXT_TO_MIME, normalizeMime };
export type { RawFilePayload };

/**
 * Expands a single raw file payload into one or more normalized payloads.
 *
 * @param file   Raw payload from the WebSocket "start" message
 * @param mode   "cloud" | "local"
 *               Cloud PDF → pass-through (Gemini handles natively)
 *               Local PDF → text extraction via pdf-parse
 */
export async function preprocessFile(
  file: RawFilePayload,
  mode: "cloud" | "local" = "local",
): Promise<RawFilePayload[]> {
  const mime = normalizeMime(file.mime_type, file.filename);
  const lower = file.filename.toLowerCase();
  const normalized = { ...file, mime_type: mime };
  const sizeHint = fmtBytes(b64Bytes(file.content_b64));

  plog("PREPROCESS_START", { file: file.filename, mime, mode, size: sizeHint });

  // ── PDF ──────────────────────────────────────────────────────────────────
  if (mime === "application/pdf" || lower.endsWith(".pdf")) {
    if (mode === "cloud") {
      // Gemini reads PDFs natively via inlineData — send as-is
      plog("PREPROCESS_DONE", { file: file.filename, path: "pdf→cloud_passthrough", pages: 1 });
      return [{ ...normalized, mime_type: "application/pdf" }];
    }
    // Local: try text extraction first; fall back to image conversion (pdftoppm)
    const result = await extractPdf(normalized, mode);
    plog("PREPROCESS_DONE", {
      file: file.filename,
      path: "pdf→local",
      pages: result.length,
      outputMimes: [...new Set(result.map((r) => r.mime_type))].join("+"),
    });
    return result;
  }

  // ── DOCX ─────────────────────────────────────────────────────────────────
  if (
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/msword" ||
    lower.endsWith(".docx") ||
    lower.endsWith(".doc")
  ) {
    const result = await extractDocx(normalized);
    plog("PREPROCESS_DONE", { file: file.filename, path: "docx→text", chunks: result.length });
    return result;
  }

  // ── XLSX / XLS ───────────────────────────────────────────────────────────
  if (
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.ms-excel" ||
    lower.endsWith(".xlsx") ||
    lower.endsWith(".xls")
  ) {
    const result = await extractXlsx(normalized);
    plog("PREPROCESS_DONE", { file: file.filename, path: "xlsx→csv", sheets: result.length });
    return result;
  }

  // ── Everything else (images, text/*, csv, json) — pass-through ───────────
  plog("PREPROCESS_DONE", { file: file.filename, path: "passthrough", mime });
  return [normalized];
}
