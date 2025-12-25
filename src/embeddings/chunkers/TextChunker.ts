/**
 * Text Chunker
 * Paragraph-aware text chunking
 */

import type { RawChunk } from "../types";

export class TextChunker {
  constructor(private maxChunkSize: number = 1200) {}

  chunk(text: string): RawChunk[] {
    const chunks: RawChunk[] = [];
    
    // Split by paragraphs (double newline)
    const paragraphs = text.split(/\n\n+/).filter((p) => p.trim());

    let chunkIndex = 0;

    for (const paragraph of paragraphs) {
      if (paragraph.length > this.maxChunkSize) {
        // Further split long paragraphs by sentences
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

    return chunks;
  }
}

