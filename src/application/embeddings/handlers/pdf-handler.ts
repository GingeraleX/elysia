/**
 * PDF Handler
 * Handles PDF files
 */

import type { EmbeddingHandler, RawChunk } from "../types";
import { PdfChunker } from "../chunkers/pdf-chunker";
import { logError } from "../../../shared/pipeline-logger";

export class PdfHandler implements EmbeddingHandler {
  private chunker = new PdfChunker();

  supports(mime: string): boolean {
    return mime === "application/pdf";
  }

  sourceType(): "text" | "csv" | "pdf" {
    return "pdf";
  }

  async extractChunks(file: File): Promise<RawChunk[]> {
    // `pdf-parse` 2.x replaced the callable default export with a `PDFParse`
    // class. The adapter that used to live here read `mod.default ?? mod` and
    // called the result, which at runtime resolved to the module namespace
    // object — every PDF failed with "pdfParse is not a function" behind a cast
    // that hid exactly that. The package ships its own types, so the import is
    // used as declared and there is nothing to assert.
    const pdfParseModule = await import("pdf-parse").catch(() => {
      throw new Error("pdf-parse not available");
    });
    const { PDFParse } = pdfParseModule;

    const data = new Uint8Array(await file.arrayBuffer());
    let parser: InstanceType<typeof PDFParse> | null = null;

    try {
      parser = new PDFParse({ data });
      const { text } = await parser.getText();
      return this.chunker.chunk(text);
    } catch (error) {
      logError("❌ PDF parsing error:", error);
      throw new Error(
        `Failed to parse PDF: ${error instanceof Error ? error.message : "unknown error"}`,
        { cause: error },
      );
    } finally {
      // The parser owns a pdf.js worker; leaving it alive leaks one per upload.
      await parser?.destroy().catch(() => {});
    }
  }
}
