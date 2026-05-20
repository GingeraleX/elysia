/**
 * Turning Weaviate object fields into rows, and document values into fields.
 *
 * Three directions meet here and each has a failure mode of its own:
 *
 *  - **writing.** A document is `Record<string, unknown>` while a WeaviateField
 *    is a closed union, so a function or an infinite number has to become null
 *    here rather than travel halfway and fail the insert.
 *  - **reading.** Rows come back as loosely typed property bags; every field is
 *    read through a coercion, never a cast.
 *  - **decoding.** `field_metadata` is stored in two shapes depending on which
 *    writer touched it last, and both have to be readable.
 *
 * Nothing here touches a client: these are the pure edges of the repository, and
 * that is why they can be tested without Weaviate.
 */

import type { WeaviateField } from "weaviate-client";
import { asIsoString, asNumber, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
import type { CollectionRow } from "./service";

/** Rows as the v3 collection API returns them: fields are read through coercions. */
export type Row = Record<string, WeaviateField>;

/**
 * Narrow an arbitrary payload value to something Weaviate can store.
 *
 * Documents arrive as `Record<string, unknown>`; WeaviateField is a closed union,
 * so a value outside it (a function, a symbol, an infinite number) becomes null
 * rather than travelling halfway and failing the whole insert.
 */
const isStringField = (value: WeaviateField): value is string => typeof value === "string";
const isNumberField = (value: WeaviateField): value is number => typeof value === "number";
const isBooleanField = (value: WeaviateField): value is boolean => typeof value === "boolean";
const isDateField = (value: WeaviateField): value is Date => value instanceof Date;
const isNestedField = (value: WeaviateField): value is Record<string, WeaviateField> =>
  typeof value === "object" && value !== null && !(value instanceof Date) && !Array.isArray(value);

/**
 * An array is only storable when every item shares one primitive type — Weaviate
 * has text[]/number[]/boolean[]/date[]/object[], and no tuple type. A mixed array
 * has no representation, so it becomes null instead of a half-typed property.
 */
function toFieldArray(items: unknown[]): WeaviateField {
  const mapped = items.map(toField);
  if (mapped.every(isStringField)) return mapped;
  if (mapped.every(isNumberField)) return mapped;
  if (mapped.every(isBooleanField)) return mapped;
  if (mapped.every(isDateField)) return mapped;
  if (mapped.every(isNestedField)) return mapped;
  return null;
}

function toField(value: unknown): WeaviateField {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return toFieldArray(value);
  if (typeof value === "object") {
    const nested: Record<string, WeaviateField> = {};
    for (const [key, inner] of Object.entries(value)) nested[key] = toField(inner);
    return nested;
  }
  return null;
}

export function toProperties(record: Record<string, unknown>): Row {
  const properties: Row = {};
  for (const [key, value] of Object.entries(record)) properties[key] = toField(value);
  return properties;
}

export function toCollectionRow(row: GraphQLRow): CollectionRow {
  return {
    uuid: asString(row, "uuid") ?? "",
    tenant_id: asString(row, "tenant_id"),
    name: asString(row, "name") ?? "",
    weaviate_collection_name: asString(row, "weaviate_collection_name") ?? "",
    owner_user_id: asString(row, "owner_user_id"),
    record_count: asNumber(row, "record_count"),
    status: asString(row, "status"),
    embedder_provider: asString(row, "embedder_provider"),
    embedder_model: asString(row, "embedder_model"),
    vector_field: asString(row, "vector_field"),
    metadata_json: asString(row, "metadata_json"),
    created_at: asIsoString(row, "created_at"),
    updated_at: asIsoString(row, "updated_at"),
  };
}

/** Oldest first, so a duplicated registry row resolves to the original. */
export function oldestFirst(rows: CollectionRow[]): CollectionRow[] {
  return [...rows].sort((a, b) =>
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")),
  );
}

/**
 * A value the collection API will accept for an ordering filter.
 *
 * The GraphQL builder used to pass these through as valueString or valueNumber
 * and let the server interpret them. v3 types ordering operators as number | Date
 * only, so a numeric string becomes a number and a date string becomes a Date. A
 * value that is neither is rejected rather than coerced into an accidental date —
 * `new Date("10")` is 2001, not ten.
 */
export function toComparable(value: unknown): number | Date | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const asNumber = Number(trimmed);
  if (Number.isFinite(asNumber)) return asNumber;
  const asDate = new Date(trimmed);
  return Number.isNaN(asDate.getTime()) ? null : asDate;
}

export function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** field_display_types is a flat { fieldName: displayType } map. */
export function parseDisplayTypes(text: string | undefined): Record<string, string> {
  const parsed = parseJson(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const types: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") types[key] = value;
  }
  return types;
}

/**
 * field_metadata is stored in two different shapes.
 *
 * The analyser writes an ARRAY of FieldStat objects. updateCollectionMetadata
 * writes back the display DICTIONARY it was handed. The read path assumed the
 * array unconditionally, so the first metadata update made every later read throw
 * "{} is not iterable" — the collection's metadata became unreadable until the
 * row was re-analysed. Both shapes are accepted here, and a dictionary is passed
 * through unchanged so an edit cannot flatten stats it never saw.
 */
export function metadataFieldsFrom(parsed: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = {};

  if (Array.isArray(parsed)) {
    for (const rawField of parsed) {
      const isObject = typeof rawField === "object" && rawField !== null;
      const record = (isObject ? rawField : {}) as Record<string, unknown>;
      const name = typeof rawField === "string" ? rawField : (record.name ?? rawField);
      const stat: Record<string, unknown> = isObject ? record : { name };
      const inferredType = stat.inferred_type ?? stat.type ?? "text";

      // Build groups from top_values (frequency distribution)
      const groups: Record<string, { value: string; count: number }> = {};
      if (Array.isArray(stat.top_values)) {
        for (let i = 0; i < stat.top_values.length; i++) {
          const tv = stat.top_values[i];
          groups[String(i)] = { value: String(tv.value ?? tv), count: tv.count ?? 0 };
        }
      }

      fields[String(name)] = {
        type: inferredType,
        name,
        description: stat.description ?? "",
        groups,
        mean: stat.mean ?? 0,
        range: [stat.min ?? 0, stat.max ?? 0],
        date_range: [],
        date_mean: "",
        unique_count: stat.unique_count ?? 0,
        null_count: stat.null_count ?? 0,
        sample_text_lengths: stat.sample_text_lengths ?? null,
      };
    }
    return fields;
  }

  if (parsed && typeof parsed === "object") {
    for (const [name, stat] of Object.entries(parsed)) fields[name] = stat;
  }
  return fields;
}
