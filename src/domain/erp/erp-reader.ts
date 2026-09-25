import {
  erpOrderFields,
  isErpAggregateField,
  isErpGroupField,
  isSafeErpField,
  isSafeErpModel,
} from "./erp-policy";
import { isJsonArray, isJsonScalar, isPlainJsonObject } from "./erp-json";

export interface ErpField {
  label: string;
  type: string;
  relation?: string;
  /** Odoo requires a value before the record can be created. */
  required?: boolean;
  /** Odoo locks the field; a write must not set it. */
  readonly?: boolean;
  /**
   * Odoo derives the field from others (non-empty depends). A derived link is
   * Odoo's to fill; a derived scalar the reader supplies is Odoo's only when
   * nothing sets it.
   */
  computed?: boolean;
}

export type ErpScalar = string | number | boolean | null;
export type ErpPredicate =
  | [field: string, operator: "=" | "!=" | ">" | ">=" | "<" | "<=" | "=?", value: ErpScalar]
  | [
      field: string,
      operator: "like" | "not like" | "ilike" | "not ilike" | "=like" | "=ilike",
      value: string,
    ]
  | [field: string, operator: "in" | "not in", value: ErpScalar[]];
// Odoo implicitly ANDs complete prefix expressions.
export type ErpDomain = (ErpPredicate | "&" | "|" | "!")[];

type QueryBase = { model: string; domain: ErpDomain; limit?: number };
export type ErpReadQuery = QueryBase &
  (
    | { method: "search_read"; fields?: string[]; order?: string; groupBy?: never }
    | { method: "search_count"; fields?: never; order?: never; groupBy?: never }
    | { method: "read_group"; fields?: string[]; groupBy?: string[]; order?: string }
  );

export interface ErpReadResult {
  records: Record<string, unknown>[];
  /**
   * How many records match the query, exactly.
   *
   * The count is a scalar, not a page of rows, so it is not capped by the
   * connection's row limit: a table with four hundred rows answers "four
   * hundred", not "at least the limit".
   */
  count?: number;
}

// Authorization and company scope belong to the adapter, not generic RPC callers.
export interface ErpReader {
  describe(model: string, signal?: AbortSignal): Promise<Record<string, ErpField>>;
  read(query: ErpReadQuery, signal?: AbortSignal): Promise<ErpReadResult>;
  identity(signal?: AbortSignal): Promise<{ userId: number; companyIds: number[] }>;
}

const COMMON = ["method", "model", "domain", "limit"];
// Closed runtime schema per discriminator, deliberately independent of HTTP/frameworks.
const QUERY_KEYS = {
  search_read: [...COMMON, "fields", "order"],
  search_count: COMMON,
  read_group: [...COMMON, "fields", "groupBy", "order"],
} as const;
const COMPARISONS = new Set(["=", "!=", ">", ">=", "<", "<=", "=?"]);
const PATTERNS = new Set(["like", "not like", "ilike", "not ilike", "=like", "=ilike"]);

function domain(value: unknown): value is ErpDomain {
  if (!isJsonArray(value, 100)) return false;
  if (value.length === 0) return true;
  let pending = 1;
  for (const token of value) {
    if (pending === 0) pending = 1; // implicit AND
    if (token === "&" || token === "|") {
      pending++;
      continue;
    }
    if (token === "!") continue;
    if (!isJsonArray(token, 3) || token.length !== 3) return false;
    const [field, operator, operand] = token;
    if (typeof field !== "string" || !isSafeErpField(field) || typeof operator !== "string")
      return false;
    if (COMPARISONS.has(operator)) {
      if (!isJsonScalar(operand)) return false;
    } else if (PATTERNS.has(operator)) {
      if (typeof operand !== "string" || operand.length > 2000) return false;
    } else if (operator === "in" || operator === "not in") {
      if (!isJsonArray(operand, 100) || !operand.every(isJsonScalar)) return false;
    } else return false;
    pending--;
  }
  return pending === 0;
}

function stringList(value: unknown, check: (field: string) => boolean): value is string[] {
  return (
    isJsonArray(value, 50) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && check(item)) &&
    new Set(value).size === value.length
  );
}

export function parseErpReadQuery(value: unknown): ErpReadQuery | null {
  try {
    // JSON input must not smuggle accessors, symbols, or non-enumerable overrides.
    if (!isPlainJsonObject(value)) return null;
    const query = value;
    const method = query.method;
    if (method !== "search_read" && method !== "search_count" && method !== "read_group")
      return null;
    const allowed: readonly string[] = QUERY_KEYS[method];
    if (Object.keys(query).some((key) => !allowed.includes(key))) return null;
    if (typeof query.model !== "string" || !isSafeErpModel(query.model) || !domain(query.domain))
      return null;
    if (
      Object.prototype.hasOwnProperty.call(query, "limit") &&
      (!Number.isSafeInteger(query.limit) || Number(query.limit) < 1 || Number(query.limit) > 100)
    )
      return null;
    if (
      Object.prototype.hasOwnProperty.call(query, "fields") &&
      !stringList(
        query.fields,
        method === "read_group"
          ? isErpAggregateField
          : (field) => !field.includes(".") && isSafeErpField(field),
      )
    )
      return null;
    if (
      Object.prototype.hasOwnProperty.call(query, "groupBy") &&
      !stringList(query.groupBy, isErpGroupField)
    )
      return null;
    if (
      Object.prototype.hasOwnProperty.call(query, "order") &&
      (typeof query.order !== "string" || !erpOrderFields(query.order))
    )
      return null;
    const serialized = JSON.stringify(query);
    if (serialized.length > 32_768) return null;
    return JSON.parse(serialized) as ErpReadQuery;
  } catch {
    return null;
  }
}
