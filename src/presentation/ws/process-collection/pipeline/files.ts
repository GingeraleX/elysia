/**
 * What happens to the bytes before any model sees them: keep a copy for the
 * download endpoint, then let the preprocessor turn each file into pages
 * (PDF → text or images, DOCX → text, XLSX → one CSV per sheet). Both steps are
 * best-effort — a failure falls back to the raw file rather than losing it.
 */
import {
  preprocessFile,
  type RawFilePayload,
} from "../../../../application/ingestion/file-preprocessor";
import { plog } from "../../../../shared/pipeline-logger";

/** Save the originals under the collection's uploads directory. */
export async function saveUploadFiles(
  dir: string,
  files: readonly RawFilePayload[],
): Promise<void> {
  try {
    const { mkdir } = await import("fs/promises");
    await mkdir(dir, { recursive: true });
    for (const rawFile of files) {
      try {
        const buf = Buffer.from(rawFile.content_b64, "base64");
        const safeName = rawFile.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
        await Bun.write(`${dir}/${safeName}`, buf);
      } catch (saveErr) {
        console.warn(
          `[WS process_collection] Could not save original file "${rawFile.filename}" (non-fatal):`,
          (saveErr as Error).message,
        );
      }
    }
  } catch (mkdirErr) {
    console.warn(
      "[WS process_collection] Could not create uploads dir (non-fatal):",
      (mkdirErr as Error).message,
    );
  }
}

/** Expand every file into the pages the extraction loop will see. */

export async function preprocessFiles(
  files: readonly RawFilePayload[],
  mode: "cloud" | "local",
): Promise<RawFilePayload[]> {
  const expandedFiles: Array<{ filename: string; content_b64: string; mime_type: string }> = [];
  for (const rawFile of files) {
    try {
      const expanded = await preprocessFile(rawFile, mode as "cloud" | "local");
      expandedFiles.push(...expanded);
    } catch (ppErr) {
      console.warn(
        `[WS process_collection] Preprocessor failed for ${rawFile.filename}:`,
        (ppErr as Error).message,
      );
      expandedFiles.push(rawFile); // fallback: use raw file
    }
  }

  plog("PREPROCESS_SUMMARY", {
    inputFiles: files.length,
    expandedPages: expandedFiles.length,
    mimes: [...new Set(expandedFiles.map((f) => f.mime_type))].join(", "),
    pages: expandedFiles.map((f) => f.filename).join(" | "),
  });

  return expandedFiles;
}
