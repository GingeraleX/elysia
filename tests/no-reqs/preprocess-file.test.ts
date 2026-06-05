import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { preprocessFile } from "../../src/application/ingestion/file-preprocessor";
import { normalizeMime } from "../../src/application/ingestion/preprocess/normalize-mime";
import * as extractPdf from "../../src/application/ingestion/preprocess/extract-pdf";
import * as extractDocx from "../../src/application/ingestion/preprocess/extract-docx";
import * as extractXlsx from "../../src/application/ingestion/preprocess/extract-xlsx";

/**
 * Wiring test for the file-preprocessor dispatcher.
 *
 * Each of the four branches in `preprocessFile` delegates to a module
 * in `./preprocess/`. The suite below proves the delegation is real by
 * spying on the module namespace — a copy-paste handler back inside
 * the dispatcher (the shape that produced five silent duplicate
 * extractors across previous refactor checkpoints) makes exactly the
 * matching case red without touching anything else.
 *
 * `mock.module` is deliberately not used here: bun shares those
 * registrations process-wide, so a service-level test that calls into
 * a module another file mocks passes or fails by file order. Spying on
 * the namespace keeps the interception local and `mockRestore` clears
 * it. Every spy in this file returns a canned array, so no external
 * process (pdftoppm), no CJS loader (pdf-parse) and no binary fixture
 * is ever reached.
 */

const file = (name: string, mime: string) => ({
  filename: name,
  mime_type: mime,
  content_b64: Buffer.from("payload").toString("base64"),
});

const canned = (name: string, mime: string) => [
  { filename: name, content_b64: "", mime_type: mime },
];

afterEach(() => {
  // Restore between cases; the spies below share module namespaces and
  // a leaked stub would answer the next test's dispatcher.
  for (const mod of [extractPdf, extractDocx, extractXlsx]) {
    for (const key of Object.keys(mod)) {
      const fn = (mod as Record<string, unknown>)[key];
      if (typeof fn === "function" && "mockRestore" in fn) {
        (fn as { mockRestore(): void }).mockRestore();
      }
    }
  }
});

describe("preprocessFile dispatches to the extracted modules", () => {
  it("routes a local PDF to extractPdf with the normalized MIME and the mode", async () => {
    const spy = spyOn(extractPdf, "extractPdf").mockResolvedValue(
      canned("doc.pdf (Page 1/1)", "text/plain"),
    );
    const result = await preprocessFile(file("doc.pdf", "application/pdf"), "local");
    expect(spy.mock.calls.length).toBe(1);
    // The dispatcher normalizes before calling the extractor.
    const [passedFile, passedMode] = spy.mock.calls[0] ?? [];
    expect(passedFile?.mime_type).toBe("application/pdf");
    expect(passedMode).toBe("local");
    expect(result).toEqual(canned("doc.pdf (Page 1/1)", "text/plain"));
  });

  it("routes a cloud PDF to the pass-through branch and never calls extractPdf", async () => {
    const spy = spyOn(extractPdf, "extractPdf").mockResolvedValue(
      canned("never.pdf", "never/mime"),
    );
    const result = await preprocessFile(file("invoice.pdf", "application/pdf"), "cloud");
    // Cloud Gemini handles PDFs natively via inlineData — the whole
    // point of the branch is that the extractor is NOT reached.
    expect(spy.mock.calls.length).toBe(0);
    expect(result).toEqual([{ ...file("invoice.pdf", "application/pdf") }]);
    expect(result[0]?.mime_type).toBe("application/pdf");
  });

  it("routes a DOCX to extractDocx", async () => {
    const spy = spyOn(extractDocx, "extractDocx").mockResolvedValue(
      canned("notes.docx", "text/plain"),
    );
    const result = await preprocessFile(file("notes.docx", ""), "local");
    expect(spy.mock.calls.length).toBe(1);
    expect(spy.mock.calls[0]?.[0]?.mime_type).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(result).toEqual(canned("notes.docx", "text/plain"));
  });

  it("routes a legacy .doc to extractDocx via the msword MIME", async () => {
    const spy = spyOn(extractDocx, "extractDocx").mockResolvedValue(
      canned("old.doc", "text/plain"),
    );
    await preprocessFile(file("old.doc", "application/msword"), "local");
    expect(spy.mock.calls.length).toBe(1);
  });

  it("routes an XLSX to extractXlsx", async () => {
    const spy = spyOn(extractXlsx, "extractXlsx").mockResolvedValue(
      canned("sheet.xlsx — Sheet: Q1", "text/csv"),
    );
    const result = await preprocessFile(file("sheet.xlsx", ""), "local");
    expect(spy.mock.calls.length).toBe(1);
    expect(result[0]?.mime_type).toBe("text/csv");
  });

  it("routes a legacy .xls to extractXlsx via the ms-excel MIME", async () => {
    const spy = spyOn(extractXlsx, "extractXlsx").mockResolvedValue(
      canned("old.xls — Sheet: 1", "text/csv"),
    );
    await preprocessFile(file("old.xls", "application/vnd.ms-excel"), "local");
    expect(spy.mock.calls.length).toBe(1);
  });

  it("passes through an image, a text file, a JSON or a CSV unchanged", async () => {
    // A pass-through returns the file with its normalized MIME; it
    // reaches neither extractor branch.
    for (const [name, mime, want] of [
      ["cat.png", "image/png", "image/png"],
      ["readme.txt", "text/plain", "text/plain"],
      ["state.json", "application/json", "application/json"],
      ["rows.csv", "text/csv", "text/csv"],
    ] as const) {
      const result = await preprocessFile(file(name, mime), "local");
      expect(result).toHaveLength(1);
      expect(result[0]?.mime_type).toBe(want);
    }
  });

  it("normalizes the empty MIME before the branch decides, so a PDF without a sniffed type still reaches extractPdf", async () => {
    // The dispatch reads the *normalized* MIME, so a File that arrived
    // with `application/octet-stream` still gets the pdf branch when
    // the filename says `.pdf`.
    expect(normalizeMime("", "receipt.pdf")).toBe("application/pdf");
    const spy = spyOn(extractPdf, "extractPdf").mockResolvedValue(
      canned("receipt.pdf", "text/plain"),
    );
    await preprocessFile(file("receipt.pdf", ""), "local");
    expect(spy.mock.calls.length).toBe(1);
  });

  it("falls back to the raw payload for an unknown extension, and touches no extractor", async () => {
    const pdfSpy = spyOn(extractPdf, "extractPdf").mockResolvedValue(canned("never.pdf", "never"));
    const docxSpy = spyOn(extractDocx, "extractDocx").mockResolvedValue(
      canned("never.docx", "never"),
    );
    const xlsxSpy = spyOn(extractXlsx, "extractXlsx").mockResolvedValue(
      canned("never.xlsx", "never"),
    );

    const result = await preprocessFile(file("mystery.xyz", ""), "local");
    expect(result).toHaveLength(1);
    expect(result[0]?.mime_type).toBe("application/octet-stream");
    expect(pdfSpy.mock.calls.length).toBe(0);
    expect(docxSpy.mock.calls.length).toBe(0);
    expect(xlsxSpy.mock.calls.length).toBe(0);
  });
});
