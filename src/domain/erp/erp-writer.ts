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

type WriteBase = { model: string };

/**
 * One write the reader may approve.
 *
 * A create carries the records it creates — one record is the ordinary case,
 * several are a bulk action, and they are created by a single Odoo call so
 * that they land together or not at all. A write carries the records it
 * changes and the values it sets on them.
 */
export type ErpWriteQuery =
  | (WriteBase & { method: "create"; records: Record<string, ErpWriteValue>[] })
  | (WriteBase & { method: "write"; ids: number[]; vals: Record<string, ErpWriteValue> });

/**
 * The writes one proposal carries.
 *
 * A proposal is one decision, so every write in it is on one model and of one
 * method: the card shows one model, and the adapter describes one model once.
 * A batch of more than one write is what makes a faithful reverse of a bulk
 * edit possible — each record held its own values, so each needs its own
 * reverse.
 */
export type ErpWriteBatch = ErpWriteQuery[];

/** How many records one create may carry: enough for a bulk action, few enough to read. */
export const MAX_CREATE_RECORDS = 50;

/**
 * How many writes one proposal may carry.
 *
 * A reverse of a bulk edit carries one write per distinct before-image, and a
 * bulk edit touches at most `MAX_TARGET_IDS` records, so the limit matches it:
 * every write that can be proposed can also be undone.
 */
export const MAX_BATCH_WRITES = 50;

/** How many records one write may change. */
const MAX_TARGET_IDS = 50;

/** How many fields one record may set. */
const MAX_RECORD_FIELDS = 50;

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
  create: ["method", "model", "records"],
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
  return (
    isJsonArray(value, MAX_TARGET_IDS) && value.length > 0 && positiveIds(value, MAX_TARGET_IDS)
  );
}

function writeValue(value: unknown): value is ErpWriteValue {
  if (isJsonScalar(value)) return true;
  // A relational id list; an empty list clears the relation.
  return isJsonArray(value, MAX_TARGET_IDS) && positiveIds(value, MAX_TARGET_IDS);
}

/**
 * One record's values: the fields a write sets on it.
 *
 * The same shape serves a `write`'s single set of values and each of a
 * `create`'s records, so both boundaries hold the rule in one place.
 */
export function isErpWriteValues(value: unknown): value is Record<string, ErpWriteValue> {
  if (!isPlainJsonObject(value)) return false;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_RECORD_FIELDS) return false;
  // Writes set direct fields only — a dotted path is a read traversal, not a target.
  return entries.every(
    ([field, item]) => !field.includes(".") && isSafeErpField(field) && writeValue(item),
  );
}

/**
 * The records a `create` makes: at least one, at most a card's worth.
 *
 * Every record holds its own values, so a bulk create is not one record with
 * several names — it is several records that land together.
 */
function createRecords(value: unknown): value is Record<string, ErpWriteValue>[] {
  if (!isJsonArray(value, MAX_CREATE_RECORDS)) return false;
  if (value.length === 0) return false;
  return value.every((record) => isErpWriteValues(record));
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
    if (method === "create") {
      if (!createRecords(query.records)) return null;
    } else {
      if (!isErpWriteValues(query.vals)) return null;
      if (!targetIds(query.ids)) return null;
    }
    const serialized = JSON.stringify(query);
    if (serialized.length > 32_768) return null;
    return JSON.parse(serialized) as ErpWriteQuery;
  } catch {
    return null;
  }
}

/**
 * The writes one proposal carries.
 *
 * A proposal is one decision, so every write in it is on one model and of one
 * method: the card shows one model, and the adapter describes one model once.
 * A batch of more than one write is what makes a faithful reverse of a bulk
 * edit possible — each record held its own values, so each needs its own
 * reverse.
 */
export function parseErpWriteBatch(value: unknown): ErpWriteBatch | null {
  try {
    if (!isJsonArray(value, MAX_BATCH_WRITES)) return null;
    if (value.length === 0) return null;
    const queries: ErpWriteBatch = [];
    for (const member of value) {
      const query = parseErpWriteQuery(member);
      if (!query) return null;
      queries.push(query);
    }
    const first = queries[0];
    if (!first) return null;
    const model = first.model;
    const method = first.method;
    if (!queries.every((query) => query.model === model && query.method === method)) return null;
    if (JSON.stringify(queries).length > 32_768) return null;
    return queries;
  } catch {
    return null;
  }
}
