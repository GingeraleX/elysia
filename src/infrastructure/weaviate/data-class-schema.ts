/**
 * The shape of a collection's data class.
 *
 * A collection's rows live in a Weaviate class named after the collection, and
 * every record of every tenant that shares the collection lives in it too —
 * separated by the `tenant_id` property. That class used to be described twice:
 * once as a literal in the ingestion socket, which created it on demand, and
 * nowhere else. Anything that had to reason about the class — the operator's
 * rebuild, a schema check — had nothing to read, so it grew its own copy, and
 * the copies drifted.
 *
 * This module is the one description. The ingestion creates the class from it,
 * and the rebuild brings an existing class up to it, so a class the ingestion
 * would create and a class the rebuild produces are the same class.
 *
 * The properties are the ones the ingestion has always written: the record's
 * text, its categorisation, the values the analysis derived, and the
 * `tenant_id` that keeps the rows apart. `tokenization` is deliberately absent,
 * exactly as it was in the literal — Weaviate cannot change a live property's
 * tokenization, so declaring one here that the deployed classes do not carry
 * would make the rebuild promise something it cannot keep.
 */
import type { ClassDefinition, ClassProperty } from "./schemas";

/** The properties every collection's records carry. */
export const DATA_CLASS_PROPERTIES: readonly ClassProperty[] = [
  { name: "content", dataType: ["text"] },
  { name: "category", dataType: ["text"] },
  { name: "keywords", dataType: ["text[]"] },
  { name: "primary_date", dataType: ["text"] },
  { name: "primary_value", dataType: ["number"] },
  { name: "status", dataType: ["text"] },
  { name: "priority", dataType: ["text"] },
  { name: "image_url", dataType: ["text"] },
  { name: "chart_labels", dataType: ["text[]"] },
  { name: "chart_values", dataType: ["number[]"] },
  { name: "raw_details", dataType: ["text"] },
  { name: "source_filename", dataType: ["text"] },
  { name: "tenant_id", dataType: ["text"] },
];

/**
 * The class definition for one collection's data.
 *
 * A fresh copy of the properties is returned every time, so a caller that
 * edits the definition it is handed cannot change the one everybody else sees.
 */
export function dataClassSchema(className: string): ClassDefinition {
  return {
    name: className,
    description: `Ingested collection: ${className}`,
    vectorIndexType: "hnsw",
    properties: DATA_CLASS_PROPERTIES.map((property) => ({ ...property })),
  };
}
