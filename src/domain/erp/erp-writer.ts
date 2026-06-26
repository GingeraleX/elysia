import { isSafeErpField, isSafeErpModel } from "./erp-policy";
import { isJsonArray, isJsonScalar, isPlainJsonObject } from "./erp-json";
import type { ErpReader } from "./erp-reader";

/**
 * A value a write may set: a scalar, or a list of record ids for a relational
 * field. A many2one takes a single id (or null to clear it); one2many and
 * many2many take a list of ids with replace semantics. The adapter checks each
 * value against the field's live type — this boundary only fixes the shape.
 */
export type ErpWriteValue = string | number | boolean | null | number[];

type WriteBase = { model: string; vals: Record<string, ErpWriteValue> };
export type ErpWriteQuery =
  | (WriteBase & { method: "create"; ids?: never })
  | (WriteBase & { method: "write"; ids: number[] });

export interface ErpWriteResult {
  /** The ids created or updated, in the order Odoo returned them. */
  ids: number[];
}

// Writes carry the same authorization boundary as reads: the adapter enforces
// company scope and the key owner's ACLs, never a generic RPC caller.
export interface ErpWriter {
  write(query: ErpWriteQuery, signal?: AbortSignal): Promise<ErpWriteResult>;
}

/** The Odoo adapter as a whole: it reads, and — only when opted in — writes. */
export type ErpClient = ErpReader & ErpWriter;

const WRITE_KEYS = {
  create: ["method", "model", "vals"],
  write: ["method", "model", "ids", "vals"],
} as const;

function positiveIds(value: unknown[], maximum: number): boolean {
  return (
    value.length <= maximum &&
    value.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0) &&
    new Set(value).size === value.length
  );
}

/** The records a `write` targets: a non-empty, unique list of positive ids. */
function targetIds(value: unknown): value is number[] {
  return isJsonArray(value, 100) && value.length > 0 && positiveIds(value, 100);
}

function writeValue(value: unknown): value is ErpWriteValue {
  if (isJsonScalar(value)) return true;
  // A relational id list; an empty list clears the relation.
  return isJsonArray(value, 100) && positiveIds(value, 100);
}

function vals(value: unknown): value is Record<string, ErpWriteValue> {
  if (!isPlainJsonObject(value)) return false;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 50) return false;
  // Writes set direct fields only — a dotted path is a read traversal, not a target.
  return entries.every(
    ([field, item]) => !field.includes(".") && isSafeErpField(field) && writeValue(item),
  );
}

export function parseErpWriteQuery(value: unknown): ErpWriteQuery | null {
  try {
    if (!isPlainJsonObject(value)) return null;
    const query = value;
    const method = query.method;
    if (method !== "create" && method !== "write") return null;
    const allowed: readonly string[] = WRITE_KEYS[method];
    if (Object.keys(query).some((key) => !allowed.includes(key))) return null;
    if (typeof query.model !== "string" || !isSafeErpModel(query.model)) return null;
    if (!vals(query.vals)) return null;
    if (method === "write" && !targetIds(query.ids)) return null;
    const serialized = JSON.stringify(query);
    if (serialized.length > 32_768) return null;
    return JSON.parse(serialized) as ErpWriteQuery;
  } catch {
    return null;
  }
}