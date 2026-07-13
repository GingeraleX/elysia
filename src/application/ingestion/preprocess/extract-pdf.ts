/**
 * PDF text extraction via pdf-parse v2, with a local-mode branch that
 * hands an image-only or low-density document to the vision stack.
 *
 * pdf-parse v2 broke the v1 API completely:
 *   v1: pdfParse(buffer, opts) → { text, numpages }      ← no longer exists
 *   v2: new PDFParse({ data: buffer, verbosity })         ← class constructor
 *       instance.getText({ pageJoiner: '\f' })            ← returns TextResult
 *       instance.destroy()                                ← cleanup
 *
 * Bun's dynamic `import()` wraps the CJS module in an ESM namespace
 * where `PDFParse` ends up as undefined. `createRequire` bypasses
 * this and returns the raw CJS exports directly — that is the whole
 * reason `loadPdfParseV2` exists as its own function instead of an
 * `await import("pdf-parse")` at the top of the module.
 *
 * Branch behaviour is documented by the plog `PDF_DECISION` events the
 * function emits; the `charDensity < 200` threshold that decides
 * "text-layered PDF" vs. "scan / image-only" is current, and pinned by
 * the characterization tests rather than tightened here.
 */
import { plog, logInfo, logWarn } from "../../../shared/pipeline-logger";
import { LOCAL_SLOTS } from "../../../domain/inference/model-registry";
import { chunkText } from "./chunk-text";
import { convertPdfToImages } from "./pdf-to-images";
import type { RawFilePayload } from "./types";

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
    logWarn("[FilePreprocessor] pdf-parse loaded but PDFParse class not found in exports");
    return null;
  } catch (e) {
    logWarn("[FilePreprocessor] pdf-parse not loadable:", (e as Error).message);
    return null;
  }
}

export async function extractPdf(
  file: RawFilePayload,
  mode: "cloud" | "local" = "local",
): Promise<RawFilePayload[]> {
  const pdfLib = await loadPdfParseV2();
  if (!pdfLib) {
    logWarn(`[FilePreprocessor] pdf-parse not available — sending raw PDF for ${file.filename}`);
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
        // Health check: verify the OCR slot is reachable before converting to images.
        // If OCR slot is down (e.g. ResourcePlanner unloaded it), skip image conversion
        // and fall back to text extraction.
        let ocrHealthy = true;
        try {
          const { probeLocalEndpoint } = await import("../ingestion-engine");
          const health = await probeLocalEndpoint();
          // Only a router has an OCR slot that can be down; a single-model server
          // is the reader itself.
          ocrHealthy = !(health.isRouter && health.slots.ocr === false);
        } catch {
          // Import or health check failed — assume healthy (best effort)
        }

        plog("SLOT_HEALTH", { port: LOCAL_SLOTS.ocr, healthy: ocrHealthy });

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
            logWarn(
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
          logWarn(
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
      logWarn(`[FilePreprocessor] ${file.filename}: no text layer — falling back to raw PDF`);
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
    logWarn(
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
