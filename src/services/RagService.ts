/**
 * RAG Service
 * Handles file processing and chunking
 */

export interface Chunk {
  content: string;
  index: number;
  metadata?: Record<string, any>;
}

export class RagService {
  private readonly CHUNK_SIZE = 500; // characters
  private readonly CHUNK_OVERLAP = 50; // characters

  /**
   * Process text file into chunks
   */
  processTextFile(text: string, fileName: string): Chunk[] {
    console.log(`📝 Processing text file: ${fileName}`);

    // Split by paragraphs/double newlines first
    const paragraphs = text.split(/\n\n+/).filter((p) => p.trim().length > 0);

    const chunks: Chunk[] = [];
    let chunkIndex = 0;

    for (const para of paragraphs) {
      // If paragraph fits in one chunk, use as-is
      if (para.length <= this.CHUNK_SIZE) {
        chunks.push({
          content: para.trim(),
          index: chunkIndex++,
          metadata: { fileName, chunkType: "paragraph" },
        });
      } else {
        // Split paragraph into chunks with overlap
        const subChunks = this.splitIntoChunks(para);
        for (const chunk of subChunks) {
          chunks.push({
            content: chunk,
            index: chunkIndex++,
            metadata: { fileName, chunkType: "sub_paragraph" },
          });
        }
      }
    }

    console.log(`   ✅ Created ${chunks.length} chunks`);
    return chunks;
  }

  /**
   * Process CSV file into chunks
   */
  processCsvFile(csvText: string, fileName: string): Chunk[] {
    console.log(`📊 Processing CSV file: ${fileName}`);

    const lines = csvText.split("\n").filter((line) => line.trim().length > 0);

    if (lines.length === 0) {
      return [];
    }

    // Parse header
    const headers = lines[0].split(",").map((h) => h.trim());

    const chunks: Chunk[] = [];

    // Each row becomes a chunk, formatted as key:value pairs
    for (let i = 1; i < lines.length; i++) {
      const values = lines[i].split(",").map((v) => v.trim());
      const rowObj: Record<string, string> = {};

      headers.forEach((header, idx) => {
        rowObj[header] = values[idx] || "";
      });

      chunks.push({
        content: Object.entries(rowObj).map(([k, v]) => `${k}: ${v}`).join(", "),
        index: i - 1,
        metadata: { fileName, rowIndex: i - 1, chunkType: "csv_row" },
      });
    }

    console.log(`   ✅ Created ${chunks.length} chunks from CSV`);
    return chunks;
  }

  /**
   * Process JSON file into chunks
   */
  processJsonFile(jsonText: string, fileName: string): Chunk[] {
    console.log(`📋 Processing JSON file: ${fileName}`);

    try {
      const data = JSON.parse(jsonText);

      // Handle both array and single object
      const records = Array.isArray(data) ? data : [data];

      const chunks: Chunk[] = records
        .map((record, index) => ({
          content:
            typeof record === "string"
              ? record
              : Object.entries(record)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(", "),
          index,
          metadata: { fileName, recordIndex: index, chunkType: "json_record" },
        }))
        .filter((chunk) => chunk.content.trim().length > 0);

      console.log(`   ✅ Created ${chunks.length} chunks from JSON`);
      return chunks;
    } catch (error) {
      console.error(`❌ JSON parsing error:`, error);
      throw new Error(`Failed to parse JSON: ${error instanceof Error ? error.message : "unknown"}`);
    }
  }

  /**
   * Process PDF file into chunks (placeholder - needs pdf-parse)
   */
  processPdfFile(fileName: string): Chunk[] {
    console.log(`📄 Processing PDF file: ${fileName}`);
    // TODO: Implement PDF processing with pdf-parse
    console.log(`   ⚠️  PDF processing not yet implemented`);
    return [];
  }

  /**
   * Split text into chunks with overlap
   */
  private splitIntoChunks(text: string): string[] {
    const chunks: string[] = [];
    let start = 0;

    while (start < text.length) {
      let end = Math.min(start + this.CHUNK_SIZE, text.length);

      // Try to end at word boundary
      if (end < text.length) {
        const lastSpace = text.lastIndexOf(" ", end);
        if (lastSpace > start) {
          end = lastSpace;
        }
      }

      chunks.push(text.substring(start, end).trim());

      // Move start with overlap
      start = end - this.CHUNK_OVERLAP;
    }

    return chunks;
  }
}

export const ragService = new RagService();

