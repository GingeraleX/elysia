import { describe, expect, it } from "bun:test";
import {
  EXT_TO_MIME,
  normalizeMime,
} from "../../src/application/ingestion/preprocess/normalize-mime";

/**
 * Characterisation for the MIME guesser.
 *
 * Bun's File reports `text/plain;charset=utf-8` for a .txt upload and
 * `application/octet-stream` for a file the browser could not sniff —
 * a plain `mime` field is therefore not trustworthy enough to dispatch
 * on. `normalizeMime` is what the preprocessor branch reads, so a
 * wrong answer here silently sends a PDF through the pass-through path
 * and the raw bytes reach the model.
 *
 * The table itself is pinned too: dropping a row silently turns a
 * supported upload into a `application/octet-stream` pass-through, so
 * a change to the list is a change to what the app can ingest.
 */

describe("normalizeMime", () => {
  it("keeps any declared MIME that is not the browser's fallback", () => {
    expect(normalizeMime("application/pdf", "invoice.pdf")).toBe("application/pdf");
    expect(normalizeMime("image/png", "cat.png")).toBe("image/png");
    expect(normalizeMime("text/plain;charset=utf-8", "readme.txt")).toBe(
      "text/plain;charset=utf-8",
    );
  });

  it("replaces an empty MIME with the extension's guess", () => {
    expect(normalizeMime("", "invoice.pdf")).toBe("application/pdf");
    expect(normalizeMime("", "sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
  });

  it("replaces the browser's `application/octet-stream` fallback with the extension's guess", () => {
    // This is the case a raw File upload often produces.
    expect(normalizeMime("application/octet-stream", "notes.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });

  it("returns `application/octet-stream` for an extension that is not in the table", () => {
    expect(normalizeMime("", "mystery.xyz")).toBe("application/octet-stream");
    expect(normalizeMime("", "no-extension")).toBe("application/octet-stream");
  });

  it("reads the extension case-insensitively", () => {
    expect(normalizeMime("", "IMG_0421.JPEG")).toBe("image/jpeg");
    expect(normalizeMime("", "Report.Pdf")).toBe("application/pdf");
  });

  it("uses the LAST dotted segment as the extension", () => {
    // `notes.backup.txt` → txt, not backup.
    expect(normalizeMime("", "notes.backup.txt")).toBe("text/plain");
  });

  it("maps every declared extension in the table", () => {
    // A dropped row is a silent regression: an upload with that suffix
    // starts answering as `application/octet-stream` and falls through
    // to the pass-through branch, so the raw bytes reach the model.
    for (const [ext, mime] of Object.entries(EXT_TO_MIME)) {
      expect(normalizeMime("", `file.${ext}`), `${ext} → ${mime}`).toBe(mime);
    }
  });
});

describe("EXT_TO_MIME", () => {
  it("declares the fourteen supported upload suffixes the wizard accepts", () => {
    // Adding a fifteenth row widens what the app can ingest; removing
    // one breaks existing uploads. Both belong in a reviewed commit
    // that updates this list on purpose.
    expect(Object.keys(EXT_TO_MIME).sort()).toEqual([
      "csv",
      "doc",
      "docx",
      "gif",
      "jpeg",
      "jpg",
      "json",
      "md",
      "pdf",
      "png",
      "txt",
      "webp",
      "xls",
      "xlsx",
    ]);
  });
});
