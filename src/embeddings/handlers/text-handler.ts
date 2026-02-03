/**
 * Text Handler
 * Handles plain text files (.txt)
 */

import type { EmbeddingHandler, RawChunk } from "../types";
import { TextChunker } from "../chunkers/text-chunker";

export class TextHandler implements EmbeddingHandler {
  private chunker = new TextChunker();

  supports(mime: string): boolean {
    return mime === "text/plain";
  }

  sourceType(): "text" | "csv" | "pdf" {
    return "text";
  }

  async extractChunks(file: File): Promise<RawChunk[]> {
    const text = await file.text();
    return this.chunker.chunk(text);
  }
}

