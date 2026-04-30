/**
 * The collection metadata an import writes.
 *
 * Pulled out of the handler so the shape can be read in one place: sources,
 * category counts, keywords, field names and the display mappings the Data page
 * renders with.
 */
import type { EmbeddedObject } from "../../../application/embeddings/types";

export interface EmbedderConfig {
  provider?: string;
  model?: string;
  field_display_types?: Record<string, string>;
  [key: string]: unknown;
}

function getTopKeywords(records: unknown[], n: number): { keyword: string; count: number }[] {
  const freq: Record<string, number> = {};
  for (const rec of records) {
    const r = rec as { properties?: { keywords?: unknown }; keywords?: unknown };
    const kws: unknown = r?.properties?.keywords ?? r?.keywords ?? [];
    if (Array.isArray(kws)) {
      for (const kw of kws) {
        if (kw && typeof kw === "string") {
          freq[kw] = (freq[kw] || 0) + 1;
        }
      }
    }
  }
  return Object.entries(freq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([keyword, count]) => ({ keyword, count }));
}

export interface ImportMetadataInput {
  collectionName: string;
  successCount: number;
  embeddedObjects: EmbeddedObject[];
  embedderConfig: EmbedderConfig;
  extractionModel?: string;
  contextLabel?: string;
  /** Already resolved from both request placements by `resolveDisplayTypes`. */
  displayMappings: Record<string, string>;
}

export function buildImportMetadata(input: ImportMetadataInput) {
  const {
    collectionName,
    successCount,
    embeddedObjects,
    embedderConfig,
    extractionModel,
    contextLabel,
    displayMappings,
  } = input;

  return {
    collection_name: collectionName,
    source_files: [
      ...new Set(
        embeddedObjects
          .map((o) => (o.properties.file_name as string | undefined) || o.properties.fileName)
          .filter(Boolean),
      ),
    ],
    record_count: successCount,
    category_breakdown: Object.fromEntries(
      Object.entries(
        embeddedObjects.reduce((acc: Record<string, number>, o) => {
          const cat = (o.properties.category as string | undefined) || "Unknown";
          acc[cat] = (acc[cat] || 0) + 1;
          return acc;
        }, {}),
      ),
    ),
    top_keywords: getTopKeywords(embeddedObjects, 20),
    field_names: Object.keys(embeddedObjects[0]?.properties || {}),
    display_mappings: displayMappings,
    embedder_model: embedderConfig.model || "unknown",
    extraction_model: extractionModel || "unknown",
    context_label: contextLabel || "",
    ingested_at: new Date().toISOString(),
  };
}
