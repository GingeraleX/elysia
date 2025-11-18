/**
 * Embedding Service
 * Clean, simple local embedding using sentence-transformers
 */

import { pipeline } from "@xenova/transformers";

export interface EmbeddingResult {
  text: string;
  vector: number[];
}

export class EmbeddingService {
  private extractor: any = null;
  private isInitializing = false;

  private readonly MODEL = "Xenova/all-MiniLM-L6-v2";
  private readonly BATCH_SIZE = 32;

  async embed(texts: string[]): Promise<number[][]> {
    // Initialize model on first use
    if (!this.extractor && !this.isInitializing) {
      await this.initialize();
    }

    // Wait for initialization if in progress
    let attempts = 0;
    while (this.isInitializing && attempts < 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      attempts++;
    }

    if (!this.extractor) {
      throw new Error("Failed to initialize embedding model");
    }

    // Process in batches
    const results: number[][] = [];

    for (let i = 0; i < texts.length; i += this.BATCH_SIZE) {
      const batch = texts.slice(i, i + this.BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (text) => {
          try {
            const result = await this.extractor(text, {
              pooling: "mean",
              normalize: true,
            });
            return Array.from(result.data);
          } catch (error) {
            console.error(`Error embedding text: ${error}`);
            // Return zero vector as fallback
            return new Array(384).fill(0);
          }
        })
      );

      results.push(...batchResults);

      const progress = Math.min(i + this.BATCH_SIZE, texts.length);
      console.log(`   📊 Embedded: ${progress}/${texts.length}`);
    }

    return results;
  }

  private async initialize(): Promise<void> {
    if (this.isInitializing) return;

    this.isInitializing = true;
    try {
      console.log(`⏳ Loading embedding model: ${this.MODEL}`);
      this.extractor = await pipeline("feature-extraction", this.MODEL);
      console.log(`✅ Model loaded successfully`);
    } catch (error) {
      console.error(`❌ Failed to load model:`, error);
      throw error;
    } finally {
      this.isInitializing = false;
    }
  }

  getDimension(): number {
    return 384; // MiniLM-L6-v2 dimension
  }

  getModelName(): string {
    return this.MODEL;
  }
}

// Export singleton instance
export const embeddingService = new EmbeddingService();

