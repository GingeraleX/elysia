/**
 * Batch Processor
 * Handles embedding batching with retry logic
 */

import type { EmbeddedObject, EmbeddingRetryOptions, ModelProvider } from "./types";
import { logInfo, logError } from "../../shared/pipeline-logger";

export class BatchProcessor {
  constructor(
    private provider: ModelProvider,
    private batchSize: number = 32,
    private retries: EmbeddingRetryOptions = { maxAttempts: 3, baseDelayMs: 300 },
  ) {}

  async embedObjects(pending: EmbeddedObject[]): Promise<EmbeddedObject[]> {
    const result: EmbeddedObject[] = [];

    logInfo(`📦 Processing ${pending.length} objects in batches of ${this.batchSize}`);

    for (let i = 0; i < pending.length; i += this.batchSize) {
      const slice = pending.slice(i, i + this.batchSize);
      const texts = slice.map((o) => o.properties.content);

      const batchNum = Math.floor(i / this.batchSize) + 1;
      const totalBatches = Math.ceil(pending.length / this.batchSize);
      logInfo(`⏳ Batch ${batchNum}/${totalBatches}`);

      try {
        const vectors = await this.withRetry(() => this.provider.embed(texts));

        slice.forEach((obj, idx) => {
          // A provider that returns fewer vectors than inputs would leave a hole;
          // skipping the hole is better than storing `undefined` as a vector.
          const vector = vectors[idx];
          if (vector !== undefined) obj.vector = vector;
        });

        result.push(...slice);
        logInfo(`✓ Batch processed: ${slice.length} objects`);
      } catch (error) {
        logError(`❌ Batch failed after retries: ${error}`);
        throw error;
      }
    }

    return result;
  }

  private async withRetry<T>(fn: () => Promise<T>, attempt: number = 1): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (attempt < this.retries.maxAttempts) {
        const delay = this.retries.baseDelayMs * Math.pow(2, attempt - 1);
        logInfo(`⚠️  Retry attempt ${attempt + 1}/${this.retries.maxAttempts} after ${delay}ms`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        return this.withRetry(fn, attempt + 1);
      }
      throw error;
    }
  }
}
