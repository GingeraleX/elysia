/**
 * PDF Chunker
 * Section-aware PDF chunking
 */

import type { RawChunk } from "../types";

export class PdfChunker {
  constructor(private maxChunkSize: number = 1000) {}

  chunk(text: string): RawChunk[] {
    const chunks: RawChunk[] = [];

    // Split by form feed (page breaks) then by paragraphs
    const pages = text.split(/\f/);
    let chunkIndex = 0;

    for (const page of pages) {
      const paragraphs = page.split(/\n\n+/).filter((p) => p.trim());

      for (const paragraph of paragraphs) {
        if (paragraph.length > this.maxChunkSize) {
          // Split long paragraphs
          const sentences = paragraph.match(/[^.!?]+[.!?]+/g) || [paragraph];
          let currentChunk = "";

          for (const sentence of sentences) {
            if ((currentChunk + sentence).length > this.maxChunkSize) {
              if (currentChunk.trim()) {
                chunks.push({
                  content: currentChunk.trim(),
                  index: chunkIndex++,
                });
              }
              currentChunk = sentence;
            } else {
              currentChunk += sentence;
            }
          }

          if (currentChunk.trim()) {
            chunks.push({
              content: currentChunk.trim(),
              index: chunkIndex++,
            });
          }
        } else if (paragraph.trim()) {
          chunks.push({
            content: paragraph.trim(),
            index: chunkIndex++,
          });
        }
      }
    }

    return chunks;
  }
}

