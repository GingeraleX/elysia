/**
 * JSON Embedding Handler
 * Processes JSON files containing array of records or objects
 */

import type { EmbeddingHandler, RawChunk } from "../types";
import { logInfo, logError } from "../../../shared/pipeline-logger";

export class JsonHandler implements EmbeddingHandler {
  supports(mime: string): boolean {
    return mime === "application/json";
  }

  sourceType(): "text" | "csv" | "pdf" {
    // Treat JSON as text for embedding model selection
    return "text";
  }

  async extractChunks(file: File): Promise<RawChunk[]> {
    logInfo(`\n📋 JSON Handler - Processing: ${file.name}`);

    try {
      const text = await file.text();
      const data = JSON.parse(text);

      // Handle both array of records and single object
      const records = Array.isArray(data) ? data : [data];

      logInfo(`✅ Parsed JSON: ${records.length} records`);

      const chunks: RawChunk[] = [];

      // Process each record - each becomes a chunk
      for (let i = 0; i < records.length; i++) {
        const record = records[i];
        const content = typeof record === "string" ? record : JSON.stringify(record);

        if (content && content.trim().length > 0) {
          chunks.push({
            content: content.trim(),
            index: i,
            metadata: {
              source: file.name,
              type: "json_record",
              recordIndex: i,
              totalRecords: records.length,
            },
          });
        }
      }

      logInfo(`📦 Created ${chunks.length} chunks from JSON`);
      return chunks;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logError(`❌ JSON processing error: ${errorMsg}`);
      throw new Error(`Failed to process JSON: ${errorMsg}`, { cause: error });
    }
  }
}
