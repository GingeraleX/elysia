/**
 * pdf-handler.test.ts — PDF ingestion against a real document.
 *
 * Offline, but not a fake: `pdf-parse` is driven for real over a minimal
 * one-page PDF, because the defect this file guards against was invisible to
 * types. The handler used to read `mod.default ?? mod` from the module
 * namespace and call it; `default` is undefined in `pdf-parse` 2.x, so every
 * upload died with "pdfParse is not a function" — behind two casts that made
 * the module look understood.
 */

import { describe, it, expect } from "bun:test";
import { PdfHandler } from "../../src/application/embeddings/handlers/pdf-handler";

/** A one-page PDF with the text "Hello PDF", hand-written so no fixture is needed. */
const MINIMAL_PDF = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R /Size 6 >>
%%EOF
`;

function pdfFile(): File {
  return new File([new TextEncoder().encode(MINIMAL_PDF)], "hello.pdf", {
    type: "application/pdf",
  });
}

describe("PdfHandler", () => {
  it("claims PDFs and no other mime type", () => {
    const handler = new PdfHandler();
    expect(handler.supports("application/pdf")).toBe(true);
    expect(handler.supports("text/plain")).toBe(false);
    expect(handler.sourceType()).toBe("pdf");
  });

  it("extracts the text of a real PDF into chunks", async () => {
    const chunks = await new PdfHandler().extractChunks(pdfFile());
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.map((chunk) => chunk.content).join("\n")).toContain("Hello PDF");
    expect(chunks.map((chunk) => chunk.index)).toEqual(chunks.map((_, i) => i));
  });

  it("reports a malformed document as a parse failure, not a crash", async () => {
    const broken = new File([new TextEncoder().encode("not a pdf at all")], "broken.pdf", {
      type: "application/pdf",
    });
    await expect(new PdfHandler().extractChunks(broken)).rejects.toThrow();
  });
});
