/**
 * HuggingFace Provider
 * Local embedding via @huggingface/transformers (the maintained successor to
 * the archived @xenova/transformers package; model ids are unchanged so stored
 * collection metadata keeps resolving).
 */

import { pipeline } from "@huggingface/transformers";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import type { ModelProvider } from "../../../application/embeddings/types";
import { logInfo, logError } from "../../../shared/pipeline-logger";

export class HuggingFaceProvider implements ModelProvider {
  private modelName: string;
  private extractor: FeatureExtractionPipeline | null = null;
  private isLoading = false;

  constructor(modelName: string) {
    this.modelName = modelName;
  }

  name(): string {
    return this.modelName;
  }

  dimension(): number {
    // Return dimension based on model
    if (this.modelName.includes("minilm")) return 384;
    if (this.modelName.includes("gte-small")) return 384;
    return 512;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!this.extractor) {
      await this.initialize();
    }

    const extractor = this.extractor;
    if (!extractor) {
      throw new Error("Embedding extractor failed to initialize");
    }

    try {
      const results = await Promise.all(
        texts.map(async (text) => {
          const result = await extractor(text, {
            pooling: "mean",
            normalize: true,
          });
          // `Tensor.data` is a union of typed arrays; Number() narrows each
          // element to a number without asserting a concrete buffer type.
          return Array.from(result.data, (value) => Number(value));
        }),
      );
      return results;
    } catch (error) {
      logError("❌ Embedding failed:", error);
      throw new Error(
        `Failed to embed texts: ${error instanceof Error ? error.message : "unknown error"}`,
        { cause: error },
      );
    }
  }

  private async initialize(): Promise<void> {
    if (this.isLoading) {
      // Wait for initialization to complete
      let attempts = 0;
      while (this.isLoading && attempts < 100) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        attempts++;
      }
      return;
    }

    this.isLoading = true;
    try {
      logInfo(`⏳ Loading model: ${this.modelName}`);
      this.extractor = await pipeline("feature-extraction", this.modelName);
      logInfo(`✓ Model loaded: ${this.modelName}`);
    } catch (error) {
      logError(`❌ Failed to load model ${this.modelName}:`, error);
      throw error;
    } finally {
      this.isLoading = false;
    }
  }
}
