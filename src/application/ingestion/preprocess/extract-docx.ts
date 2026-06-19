/**
 * DOCX → text/plain chunks via mammoth.
 *
 * Mammoth's `extractRawText` is the whole operation: read the buffer,
 * pull the paragraphs, chunk to a 6000-char budget. Any failure — the
 * library not loading, an empty result, a malformed document — returns
 * the raw payload back to the caller so ingestion continues with a
 * lossy text path rather than dropping the file.
 */
import { plog, fmtBytes, b64Bytes } from "../../../shared/pipeline-logger";
import { chunkText } from "./chunk-text";
import type { RawFilePayload } from "./types";

export async function extractDocx(file: RawFilePayload): Promise<RawFilePayload[]> {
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
