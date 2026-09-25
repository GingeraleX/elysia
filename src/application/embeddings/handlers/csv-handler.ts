/**
 * CSV Handler
 * Handles CSV files
 */

import type { EmbeddingHandler, RawChunk } from "../types";
import { CsvChunker } from "../chunkers/csv-chunker";
import { parse } from "csv-parse/sync";
import { logError } from "../../../shared/pipeline-logger";

export class CsvHandler implements EmbeddingHandler {
  private chunker = new CsvChunker();

  supports(mime: string): boolean {
    return mime === "text/csv";
  }

  sourceType(): "text" | "csv" | "pdf" {
    return "csv";
  }

  async extractChunks(file: File): Promise<RawChunk[]> {
    const text = await file.text();

    try {
      const records = parse(text, {
        columns: true,
        skip_empty_lines: true,
      });
      return this.chunker.chunk(records as Record<string, unknown>[]);
    } catch (error) {
      logError("❌ CSV parsing error:", error);
      throw new Error(
        `Failed to parse CSV: ${error instanceof Error ? error.message : "unknown error"}`,
        { cause: error },
      );
    }
  }
}
