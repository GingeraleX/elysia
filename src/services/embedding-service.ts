/**
 * Embedding Service
 * Clean, simple local embedding using sentence-transformers
 */

import { pipeline } from "@huggingface/transformers";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import { logInfo } from "../services/pipeline-logger";

export interface EmbeddingResult {
  text: string;
  vector: number[];
}

// Known dimension per model (fallback when Xenova doesn't expose it directly)
const KNOWN_DIMS: Record<string, number> = {
  "Xenova/all-MiniLM-L6-v2":                          384,
  "Xenova/all-mpnet-base-v2":                          768,
  "Xenova/gte-small":                                  384,
  "Xenova/paraphrase-multilingual-MiniLM-L12-v2":      384,
};

export class EmbeddingService {
  private extractor: FeatureExtractionPipeline | null = null;
  private isInitializing = false;

  /** Default local embed model — matches LOCAL_EMBED_MODELS[0] in modelRegistry.ts */
  static readonly DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";

  /** Per-model singleton cache so each model is loaded at most once per process. */
  private static readonly modelCache = new Map<string, EmbeddingService>();

  /**
   * Returns a cached EmbeddingService instance for the given model name.
   * Creates a new instance (and loads the model lazily) if not already cached.
   * Safe to call on every request — model loading is lazy + de-duplicated.
   */
  static forModel(modelName: string): EmbeddingService {
    const key = modelName || EmbeddingService.DEFAULT_MODEL;
    if (!EmbeddingService.modelCache.has(key)) {
      EmbeddingService.modelCache.set(key, new EmbeddingService(modelName));
    }
    return EmbeddingService.modelCache.get(key)!;
  }

  private readonly MODEL: string;
  private readonly BATCH_SIZE = 32;

  constructor(modelName?: string) {
    this.MODEL = modelName || EmbeddingService.DEFAULT_MODEL;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!this.extractor && !this.isInitializing) {
      await this.initialize();
    }

    let attempts = 0;
    while (this.isInitializing && attempts < 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      attempts++;
    }

    if (!this.extractor) {
      throw new Error(`Failed to initialize embedding model: ${this.MODEL}`);
    }
    const extractor = this.extractor;

    const results: number[][] = [];

    for (let i = 0; i < texts.length; i += this.BATCH_SIZE) {
      const batch = texts.slice(i, i + this.BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (text) => {
          try {
            const result = await extractor(text, {
              pooling: "mean",
              normalize: true,
            });
            // `Tensor.data` is a union of typed arrays; Number() narrows each
            // element to a number without asserting a concrete buffer type.
            return Array.from(result.data, (value) => Number(value));
          } catch (error) {
            console.error(`Error embedding text: ${error}`);
            return new Array(this.getDimension()).fill(0);
          }
        })
      );

      results.push(...batchResults);

      const progress = Math.min(i + this.BATCH_SIZE, texts.length);
      logInfo(`   📊 Embedded: ${progress}/${texts.length}`);
    }

    return results;
  }

  private async initialize(): Promise<void> {
    if (this.isInitializing) return;

    this.isInitializing = true;
    try {
      logInfo(`⏳ Loading embedding model: ${this.MODEL}`);
      this.extractor = await pipeline("feature-extraction", this.MODEL);
      logInfo(`✅ Model loaded successfully`);
    } catch (error) {
      console.error(`❌ Failed to load model:`, error);
      throw error;
    } finally {
      this.isInitializing = false;
    }
  }

  getDimension(): number {
    return KNOWN_DIMS[this.MODEL] ?? 384;
  }

  getModelName(): string {
    return this.MODEL;
  }
}

// Default singleton — keeps backward compatibility for all existing callers
// that import { embeddingService } without needing tenant settings.
export const embeddingService = new EmbeddingService();

