/**
 * Model Registry
 * Best models per document type
 */

import type { ModelConfig, ModelProvider } from "../../../application/embeddings/types";
import { HuggingFaceProvider } from "./hugging-face-provider";

const MODEL_CONFIGS: Record<string, ModelConfig> = {
  "text-minilm": {
    provider: "huggingface",
    modelName: "Xenova/all-MiniLM-L6-v2",
    dimension: 384,
    bestFor: ["text", "pdf"],
  },
  "csv-gte": {
    provider: "huggingface",
    modelName: "Xenova/gte-small",
    dimension: 384,
    bestFor: ["csv"],
  },
};

export function getBestModelForRole(role: "text" | "csv" | "pdf"): ModelConfig {
  if (role === "csv") {
    return MODEL_CONFIGS["csv-gte"];
  }
  if (role === "pdf") {
    return MODEL_CONFIGS["text-minilm"];
  }
  return MODEL_CONFIGS["text-minilm"];
}

export async function getModelProvider(config: ModelConfig): Promise<ModelProvider> {
  if (config.provider === "huggingface") {
    return new HuggingFaceProvider(config.modelName);
  }
  throw new Error(`Unsupported provider: ${config.provider}`);
}
