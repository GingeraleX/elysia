/**
 * CSV Chunker
 * Row-based chunking for CSV data
 */

import type { RawChunk } from "../types";

export class CsvChunker {
  chunk(records: Record<string, unknown>[]): RawChunk[] {
    return records.map((record, index) => ({
      content: JSON.stringify(record),
      index,
      metadata: {
        type: "csv_row",
      },
    }));
  }
}

