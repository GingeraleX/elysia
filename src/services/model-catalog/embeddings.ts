/**
 * Embedding and OCR model catalogs plus the per-mode resolvers.
 * The cloud entries go to Weaviate's native vectorizer; the local entries run
 * through @xenova/transformers with no API key.
 */

import { resolveCloudModel, resolveLocalModel } from "./endpoints";

// ─────────────────────────────────────────────────
// EMBEDDING MODEL CATALOG
// ─────────────────────────────────────────────────

/** Cloud vectorizer models (Weaviate text2vec-google / text2vec-openai) */
export const CLOUD_EMBED_MODELS: {
  value: string;
  label: string;
  provider: string;
  dims: number;
}[] = [
  {
    value: "gemini-embedding-001",
    label: "Gemini Embedding 001 (3072-dim)",
    provider: "gemini",
    dims: 3072,
  },
  {
    value: "text-embedding-3-small",
    label: "OpenAI Embed 3 Small (1536-dim)",
    provider: "openai",
    dims: 1536,
  },
  {
    value: "text-embedding-3-large",
    label: "OpenAI Embed 3 Large (3072-dim)",
    provider: "openai",
    dims: 3072,
  },
];

/** Local embedding models (run via @xenova/transformers — zero API key) */
export const LOCAL_EMBED_MODELS: { value: string; label: string; dims: number }[] = [
  { value: "Xenova/all-MiniLM-L6-v2", label: "MiniLM-L6 v2  (Fast · 384-dim)", dims: 384 },
  {
    value: "Xenova/all-mpnet-base-v2",
    label: "MPNet Base v2  (Best quality · 768-dim)",
    dims: 768,
  },
  { value: "Xenova/gte-small", label: "GTE Small  (Structured data · 384-dim)", dims: 384 },
  {
    value: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    label: "Multilingual MiniLM  (96 langs · 384-dim)",
    dims: 384,
  },
];

// ─────────────────────────────────────────────────

/**
 * Returns the embedding model to use for Weaviate vectorization.
 * Cloud → Gemini/OpenAI via Weaviate native vectorizer.
 * Local → @xenova/transformers sentence-transformer model ID.
 */
export function resolveEmbedModel(
  mode: "cloud" | "local",
  settings?: Record<string, unknown>,
): string {
  if (mode === "local") {
    return (settings?.LOCAL_EMBED_MODEL as string) || LOCAL_EMBED_MODELS[0].value;
  }
  return (settings?.CLOUD_EMBED_MODEL as string) || CLOUD_EMBED_MODELS[0].value;
}

/**
 * Returns the OCR/extraction model alias for ingestion.
 *
 * Cloud mode: CLOUD_OCR_MODEL ?? CLOUD_COMPLEX_MODEL (e.g. gemini-2.5-pro)
 * Local mode: LOCAL_OCR_MODEL  ?? LOCAL_COMPLEX_MODEL  (e.g. gemini-1.5-pro → Qwen 9B)
 *
 * This lets users configure a dedicated extraction model independently from
 * the main chat model in both cloud and local modes.
 */
export function resolveOcrModel(
  mode: "cloud" | "local" = "local",
  settings?: Record<string, unknown>,
): string {
  if (mode === "cloud") {
    return (settings?.CLOUD_OCR_MODEL as string) || resolveCloudModel("complex", settings);
  }
  return (settings?.LOCAL_OCR_MODEL as string) || resolveLocalModel("complex", settings);
}
