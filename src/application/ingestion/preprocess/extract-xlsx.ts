/**
 * XLSX / XLS → one `text/csv` payload per sheet.
 *
 * Each sheet is written to CSV with `blankrows: false` so a trailing
 * empty row in the workbook does not become an empty CSV record; a
 * sheet that resolves to a blank string is skipped entirely. If the
 * workbook has no non-empty sheets the raw file is returned unchanged
 * so ingestion still produces a page rather than an empty list.
 */
import { plog, fmtBytes, b64Bytes, logWarn } from "../../../shared/pipeline-logger";
import type { RawFilePayload } from "./types";

export async function extractXlsx(file: RawFilePayload): Promise<RawFilePayload[]> {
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
    logWarn(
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
