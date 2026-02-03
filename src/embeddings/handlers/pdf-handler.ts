/**
 * PDF Handler
 * Handles PDF files
 */

import type { EmbeddingHandler, RawChunk } from "../types";
import { PdfChunker } from "../chunkers/pdf-chunker";

type PdfParseFn = (buffer: ArrayBuffer) => Promise<{ text: string }>;
let pdfParse: PdfParseFn | null = null;

export class PdfHandler implements EmbeddingHandler {
  private chunker = new PdfChunker();

  supports(mime: string): boolean {
    return mime === "application/pdf";
  }

  sourceType(): "text" | "csv" | "pdf" {
    return "pdf";
  }

  async extractChunks(file: File): Promise<RawChunk[]> {
    if (!pdfParse) {
      try {
        pdfParse = (await import("pdf-parse")).default as unknown as PdfParseFn;
      } catch {
        throw new Error("pdf-parse not available");
      }
    }

    const buffer = await file.arrayBuffer();
    
    try {
      const data = await pdfParse(buffer);
      return this.chunker.chunk(data.text);
    } catch (error) {
      console.error("❌ PDF parsing error:", error);
      throw new Error(
        `Failed to parse PDF: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  }
}

