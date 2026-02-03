/**
 * HuggingFace Provider
 * Local embedding via @xenova/transformers
 */

import { pipeline } from "@xenova/transformers";
import type { ModelProvider } from "../types";
import { logInfo } from "../../services/pipeline-logger";

type FeatureExtractor = (
  text: string,
  options: { pooling: string; normalize: boolean }
) => Promise<{ data: ArrayLike<number> }>;

export class HuggingFaceProvider implements ModelProvider {
  private modelName: string;
  private extractor: FeatureExtractor | null = null;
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
          return Array.from(result.data) as number[];
        })
      );
      return results;
    } catch (error) {
      console.error("❌ Embedding failed:", error);
      throw new Error(
        `Failed to embed texts: ${error instanceof Error ? error.message : "unknown error"}`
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
      this.extractor = (await pipeline(
        "feature-extraction",
        this.modelName
      )) as unknown as FeatureExtractor;
      logInfo(`✓ Model loaded: ${this.modelName}`);
    } catch (error) {
      console.error(`❌ Failed to load model ${this.modelName}:`, error);
      throw error;
    } finally {
      this.isLoading = false;
    }
  }
}

