/**
 * CSV Chunker
 * Row-based chunking for CSV data
 */

import { RawChunk } from "../types";

export class CsvChunker {
  chunk(records: Record<string, any>[]): RawChunk[] {
    return records.map((record, index) => ({
      content: JSON.stringify(record),
      index,
      metadata: {
        type: "csv_row",
      },
    }));
  }
}

