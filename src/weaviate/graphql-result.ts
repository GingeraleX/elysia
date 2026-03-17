/**
 * Reading a GraphQL Get payload without `any`.
 *
 * weaviate-client v3 types the getter as `do(): Promise<{ data: any }>` — the same
 * leak v2 had — so a caller could index straight into `data.Get.Class[0]` and
 * receive whatever the server sent, with the compiler's blessing. Moving to v3
 * therefore does not close the leak on its own.
 *
 * This module is the single boundary where that opaque value becomes a shape we
 * can read. Container structure is validated; fields come back through coercions
 * that return `undefined` rather than trusting the wire. Nothing here casts.
 */

/** One row as GraphQL returns it: fields are unknown until read. */
export type GraphQLRow = Record<string, unknown>;

/** Weaviate's per-row metadata block. */
export interface RowMetadata {
  id?: string;
}

function isRecord(value: unknown): value is GraphQLRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A value as a row, or null. */
export function asRow(value: unknown): GraphQLRow | null {
  return isRecord(value) ? value : null;
}

/**
 * The rows of `className` from a Get payload.
 *
 * Never throws: a missing `Get`, a missing class key or a non-array answer all
 * produce an empty list, which is what the previous `data?.Get?.X || []` idiom
 * meant while typing the result as `any`.
 */
export function getRows(data: unknown, className: string): GraphQLRow[] {
  const payload = asRow(data);
  const get = payload ? asRow(payload.Get) : null;
  const rows = get?.[className];
  return Array.isArray(rows) ? rows.filter(isRecord) : [];
}

/** The first row of `className`, or null. */
export function firstRow(data: unknown, className: string): GraphQLRow | null {
  return getRows(data, className)[0] ?? null;
}

export function asString(row: GraphQLRow | null, field: string): string | undefined {
  const value = row?.[field];
  return typeof value === "string" ? value : undefined;
}

export function asNumber(row: GraphQLRow | null, field: string): number | undefined {
  const value = row?.[field];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(row: GraphQLRow | null, field: string): boolean | undefined {
  const value = row?.[field];
  return typeof value === "boolean" ? value : undefined;
}

/** The `_additional { id }` block, when the query asked for it. */
export function asMetadata(row: GraphQLRow | null): RowMetadata | undefined {
  const metadata = asRow(row?.["_additional"]);
  const id = asString(metadata, "id");
  return id ? { id } : undefined;
}
