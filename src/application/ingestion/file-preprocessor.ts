/**
 * FilePreprocessor — server-side file decoding for all supported formats.
 *
 * Runs BEFORE the IngestionEngine extraction loop in the WS handler.
 * Converts each raw file payload into one or more text/image payloads
 * that IngestionEngine.extractPage() already knows how to handle.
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
 */

import { spawnSync } from "node:child_process";
import { writeFileSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plog, fmtBytes, b64Bytes, logInfo } from "../../shared/pipeline-logger";

export interface RawFilePayload {
  filename: string;
  content_b64: string;
  mime_type: string;
}

// ─── MIME type guesser (backend) ────────────────────────────────────────────
// Used when the frontend sends an unknown or empty MIME type.

const EXT_TO_MIME: Record<string, string> = {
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

// ─── Main entry point ────────────────────────────────────────────────────────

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

// ─── PDF via pdf-parse v2 ────────────────────────────────────────────────────
//
// pdf-parse v2 broke the v1 API completely:
//   v1: pdfParse(buffer, opts) → { text, numpages }      ← no longer exists
//   v2: new PDFParse({ data: buffer, verbosity })         ← class constructor
//       instance.getText({ pageJoiner: '\f' })            ← returns TextResult
//       instance.destroy()                                ← cleanup
//
// Bun's dynamic import() wraps the CJS module in an ESM namespace where
// PDFParse ends up as undefined. createRequire bypasses this and returns
// the raw CJS exports { PDFParse, VerbosityLevel, … } directly.

interface PdfPageText {
  text?: string;
}
interface PdfTextResult {
  text?: string;
  total?: number;
  pages?: PdfPageText[];
}
interface PdfParserInstance {
  getText(opts: { pageJoiner: string }): Promise<PdfTextResult>;
  destroy(): Promise<void>;
}
type PdfParserCtor = new (opts: {
  data: Buffer;
  verbosity: number;
  disableFontFace: boolean;
}) => PdfParserInstance;

async function loadPdfParseV2(): Promise<{
  PDFParse: PdfParserCtor;
  VerbosityLevel: { ERRORS?: number };
} | null> {
  try {
    const { createRequire } = await import("module");
    const _require = createRequire(import.meta.url);
    const mod = _require("pdf-parse");
    if (typeof mod?.PDFParse === "function") {
      return { PDFParse: mod.PDFParse, VerbosityLevel: mod.VerbosityLevel ?? { ERRORS: 0 } };
    }
    console.warn("[FilePreprocessor] pdf-parse loaded but PDFParse class not found in exports");
    return null;
  } catch (e) {
    console.warn("[FilePreprocessor] pdf-parse not loadable:", (e as Error).message);
    return null;
  }
}

async function extractPdf(
  file: RawFilePayload,
  mode: "cloud" | "local" = "local",
): Promise<RawFilePayload[]> {
  const pdfLib = await loadPdfParseV2();
  if (!pdfLib) {
    console.warn(
      `[FilePreprocessor] pdf-parse not available — sending raw PDF for ${file.filename}`,
    );
    plog(
      "PDF_DECISION",
      { file: file.filename, path: "raw_fallback", reason: "pdf-parse unavailable" },
      "warn",
    );
    return [file];
  }

  const { PDFParse, VerbosityLevel } = pdfLib;

  try {
    const buffer = Buffer.from(file.content_b64, "base64");

    // v2: data is passed to the constructor, not to a separate call
    const parser = new PDFParse({
      data: buffer,
      verbosity: VerbosityLevel.ERRORS ?? 0,
      disableFontFace: true,
    });

    // getText returns TextResult { text: string, pages: PageTextResult[], total: number }
    // pageJoiner '\f' inserts form-feed characters between pages
    const result = await parser.getText({ pageJoiner: "\f" });
    await parser.destroy().catch(() => {});

    const fullText: string = result.text?.trim() ?? "";
    const totalPages: number = result.total ?? 1;
    const charDensity = fullText.length / Math.max(1, totalPages);
    // Fewer than 200 chars/page = likely image-heavy / table-heavy PDF.
    // Route through pdftoppm → vision model for better structure extraction.
    const isLowDensity = charDensity < 200;

    plog("PDF_DECISION", {
      file: file.filename,
      totalPages,
      charDensity: charDensity.toFixed(0),
      fullTextLen: fullText.length,
      isLowDensity,
      mode,
    });

    if (!fullText || fullText.length < 10 || isLowDensity) {
      // No text layer or low density (image-only / scanned / table-heavy PDF).
      // For local mode: try rendering pages to JPEG via pdftoppm so the vision model
      // (Qwen3-VL on :8083) gets processable image input instead of raw PDF bytes.
      if (mode === "local") {
        // Health check: verify OCR slot is reachable before converting to images.
        // If OCR slot is down (e.g. ResourcePlanner unloaded it), skip image conversion
        // and fall back to text extraction.
        let ocrHealthy = true;
        try {
          const { checkSlotHealth } = await import("./ingestion-engine");
          ocrHealthy = await checkSlotHealth(8083);
        } catch {
          // Import or health check failed — assume healthy (best effort)
        }

        plog("SLOT_HEALTH", { port: 8083, healthy: ocrHealthy });

        if (ocrHealthy) {
          const images = convertPdfToImages(file);
          if (images.length > 0) {
            const reason = isLowDensity
              ? `low text density (${charDensity.toFixed(0)} chars/page)`
              : "no text layer";
            logInfo(
              `[FilePreprocessor] ${file.filename}: ${reason} — converted to ${images.length} image(s) via pdftoppm`,
            );
            plog("PDF_IMAGES", { file: file.filename, images: images.length, reason });
            return images;
          }
          plog(
            "PDF_IMAGES",
            { file: file.filename, images: 0, reason: "pdftoppm returned 0 pages" },
            "warn",
          );
        } else {
          // OCR slot :8083 is down — cannot convert to images.
          // If we have ANY text (even low density), send it to the text LLM.
          // Raw PDF bytes decoded as UTF-8 = garbage → model returns 0 records.
          if (fullText && fullText.length >= 10) {
            console.warn(
              `[FilePreprocessor] ${file.filename}: OCR down, using low-density text ` +
                `(${charDensity.toFixed(0)} chars/page) as best available fallback`,
            );
            const chunks = chunkText(fullText, 4000);
            const total = chunks.length;
            plog(
              "OCR_FALLBACK",
              {
                file: file.filename,
                reason: "ocr_slot_down_but_text_exists",
                chunks: total,
                charDensity: charDensity.toFixed(0),
              },
              "warn",
            );
            return chunks.map((chunk, i) => ({
              filename: total > 1 ? `${file.filename} (Page ${i + 1}/${total})` : file.filename,
              content_b64: Buffer.from(chunk.trim()).toString("base64"),
              mime_type: "text/plain",
            }));
          }
          // Truly no text layer AND OCR down → raw PDF is last resort (expect 0 records)
          console.warn(
            `[FilePreprocessor] ${file.filename}: no text layer + OCR down — ` +
              `raw fallback (expect 0 records; start Ingest mode to fix)`,
          );
          plog(
            "OCR_FALLBACK",
            { file: file.filename, reason: "no_text_and_ocr_down_raw_fallback" },
            "warn",
          );
          return [file];
        }
      }
      console.warn(`[FilePreprocessor] ${file.filename}: no text layer — falling back to raw PDF`);
      plog(
        "PDF_DECISION",
        { file: file.filename, path: "raw_fallback", reason: "no_text_layer_cloud_mode" },
        "warn",
      );
      return [file];
    }

    // Use per-page text from result.pages when available (preserves page boundaries)
    const pageTexts: string[] = (result.pages ?? [])
      .map((p) => (typeof p.text === "string" ? p.text.trim() : ""))
      .filter((t: string) => t.length > 0);

    if (pageTexts.length > 0) {
      const total = pageTexts.length;
      plog("PDF_TEXT", { file: file.filename, path: "per_page", pages: total });
      return pageTexts.map((text: string, i: number) => ({
        filename: total > 1 ? `${file.filename} (Page ${i + 1}/${total})` : file.filename,
        content_b64: Buffer.from(text).toString("base64"),
        mime_type: "text/plain",
      }));
    }

    // Fallback: split full text on form-feed or chunk by size
    const pageSplit = fullText.split(/\f/).filter((t) => t.trim().length > 0);
    const chunks = pageSplit.length > 1 ? pageSplit : chunkText(fullText, 4000);
    const total2 = chunks.length;
    plog("PDF_TEXT", {
      file: file.filename,
      path: "chunked",
      chunks: total2,
      fullTextLen: fullText.length,
    });
    return chunks.map((chunk, i) => ({
      filename: total2 > 1 ? `${file.filename} (Page ${i + 1}/${total2})` : file.filename,
      content_b64: Buffer.from(chunk.trim()).toString("base64"),
      mime_type: "text/plain",
    }));
  } catch (e: unknown) {
    console.warn(
      `[FilePreprocessor] PDF extraction failed for ${file.filename}: ${(e as Error).message} — sending raw`,
    );
    plog(
      "PDF_DECISION",
      { file: file.filename, path: "exception_raw_fallback", error: (e as Error).message },
      "error",
    );
    // On exception, try image conversion as fallback for local mode
    if (mode === "local") {
      const images = convertPdfToImages(file);
      if (images.length > 0) return images;
    }
    return [file];
  }
}

// ─── PDF → JPEG images via pdftoppm (poppler-utils) ─────────────────────────
//
// pdftoppm is part of the poppler-utils package, standard on Ubuntu/Debian servers.
// Install: apt install poppler-utils
//
// Each PDF page is rendered at 120 DPI → JPEG. The resulting image/* files can be
// sent directly to the Qwen3-VL vision model on port 8083.
//
// Returns [] if pdftoppm is not installed or fails — caller falls back to raw PDF.

function convertPdfToImages(file: RawFilePayload): RawFilePayload[] {
  try {
    const dir = tmpdir();
    const ts = Date.now();
    const inPdf = join(dir, `ea_pdf_${ts}.pdf`);
    const outPfx = join(dir, `ea_img_${ts}`);

    writeFileSync(inPdf, Buffer.from(file.content_b64, "base64"));

    // -jpeg: output JPEG | -r 120: 120 DPI (readable + manageable size)
    const result = spawnSync("pdftoppm", ["-jpeg", "-r", "120", inPdf, outPfx], {
      timeout: 60_000, // 60s hard cap — even huge PDFs should render within this
      stdio: "ignore",
    });

    // Clean up input regardless of result
    try {
      unlinkSync(inPdf);
    } catch {
      /* ok */
    }

    if (result.status !== 0) return []; // pdftoppm not available or failed

    // Collect JPEG files named <outPfx>-NN.jpg (sorted = page order)
    const prefix = `ea_img_${ts}`;
    const pageFiles = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".jpg"))
      .sort();

    if (pageFiles.length === 0) return [];

    const total = pageFiles.length;
    const pages: RawFilePayload[] = [];

    for (const [i, pageFile] of pageFiles.entries()) {
      const p = join(dir, pageFile);
      try {
        const data = readFileSync(p);
        pages.push({
          filename: total > 1 ? `${file.filename} (Page ${i + 1}/${total})` : file.filename,
          content_b64: data.toString("base64"),
          mime_type: "image/jpeg",
        });
        try {
          unlinkSync(p);
        } catch {
          /* ok */
        }
      } catch {
        /* skip unreadable page */
      }
    }

    return pages;
  } catch {
    return []; // pdftoppm not installed or any other error
  }
}

// ─── DOCX via mammoth ────────────────────────────────────────────────────────

async function extractDocx(file: RawFilePayload): Promise<RawFilePayload[]> {
  plog("DOCX_START", { file: file.filename, size: fmtBytes(b64Bytes(file.content_b64)) });
  try {
    const mammoth = await import("mammoth");
    const buffer = Buffer.from(file.content_b64, "base64");
    const result = await mammoth.extractRawText({ buffer });
    const text = result.value?.trim() ?? "";

    if (!text || text.length < 10) {
      console.warn(`[FilePreprocessor] DOCX ${file.filename}: empty text extraction`);
      plog(
        "DOCX_DONE",
        { file: file.filename, path: "raw_fallback", textLen: text.length },
        "warn",
      );
      return [file];
    }

    const chunks = chunkText(text, 6000);
    const total = chunks.length;
    plog("DOCX_DONE", { file: file.filename, textLen: text.length, chunks: total });
    return chunks.map((chunk, i) => ({
      filename: total > 1 ? `${file.filename} (part ${i + 1}/${total})` : file.filename,
      content_b64: Buffer.from(chunk.trim()).toString("base64"),
      mime_type: "text/plain",
    }));
  } catch (e: unknown) {
    console.warn(
      `[FilePreprocessor] DOCX extraction failed for ${file.filename}: ${(e as Error).message} — sending raw`,
    );
    plog(
      "DOCX_DONE",
      { file: file.filename, path: "exception_raw_fallback", error: (e as Error).message },
      "error",
    );
    return [file];
  }
}

// ─── XLSX / XLS via xlsx ─────────────────────────────────────────────────────

async function extractXlsx(file: RawFilePayload): Promise<RawFilePayload[]> {
  plog("XLSX_START", { file: file.filename, size: fmtBytes(b64Bytes(file.content_b64)) });
  try {
    const XLSX = await import("xlsx");
    const buffer = Buffer.from(file.content_b64, "base64");
    const workbook = XLSX.read(buffer, { type: "buffer" });

    const results: RawFilePayload[] = [];
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;
      const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
      if (!csv.trim()) continue;
      results.push({
        filename: `${file.filename} — Sheet: ${sheetName}`,
        content_b64: Buffer.from(csv).toString("base64"),
        mime_type: "text/csv",
      });
    }

    plog("XLSX_DONE", {
      file: file.filename,
      sheets: workbook.SheetNames.length,
      outputSheets: results.length,
    });
    return results.length > 0 ? results : [file];
  } catch (e: unknown) {
    console.warn(
      `[FilePreprocessor] XLSX extraction failed for ${file.filename}: ${(e as Error).message} — sending raw`,
    );
    plog(
      "XLSX_DONE",
      { file: file.filename, path: "exception_raw_fallback", error: (e as Error).message },
      "error",
    );
    return [file];
  }
}

// ─── Chunker — split long text into LLM-friendly segments ───────────────────
// Prefer paragraph boundaries; fall back to hard-split at maxChars.

function chunkText(text: string, maxChars: number): string[] {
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
