/**
 * The fields a model's answer is read from — shared by the two shapes.
 *
 * A model answers a question about the database in a shape, and two shapes ask
 * for it here: the search shape (which collections, which search, which order)
 * and the aggregation shape (which collections, which filters, which metric).
 * Both answers carry the same two fields — the collections to ask of and the
 * filters to ask with — and both are read the same way.
 *
 * So the reading lives here, once. Two private copies of it would drift, and a
 * drift would show up as a filter the search accepts and the aggregation does
 * not: two filter languages in one app, which is the one thing the filter
 * compiler exists to prevent.
 */

import { FILTER_KINDS, type FilterKind } from "@enviria/contracts";
import { isRecord } from "../../shared/json-object";
import type { FilterClause, FilterNode } from "./filter-model";

/**
 * The collections the model named.
 *
 * `null` when it named none that can be read: an answer that names no
 * collection asks about nothing, and a turn that asked about nothing must not
 * be run.
 */
export function readCollectionNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") return null;
    names.push(entry.trim());
  }
  if (names.length === 0) return null;
  return names;
}

/**
 * The filters the model wrote, as the filter AST.
 *
 * `null` when they do not fit: a filter that cannot be read cannot be compiled
 * either, and a filter that cannot be compiled is a filter the database cannot
 * run.
 */
export function readFilterNodes(value: unknown): FilterNode[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const nodes: FilterNode[] = [];
  for (const entry of value) {
    const node = readNode(entry);
    if (node === null) return null;
    nodes.push(node);
  }
  return nodes;
}

/**
 * One node of a filter: a clause, or a bucket of them.
 *
 * A bucket is told apart by what it holds rather than by a name of its own:
 * upstream's `FilterBucket` (util.py 122) is a Pydantic class with `filters`
 * and `operator`, and a JSON answer has no class to say so with. A node that
 * holds filters is a bucket; a node that names a property is a clause.
 */
function readNode(value: unknown): FilterNode | null {
  if (!isRecord(value)) return null;
  if (Array.isArray(value.filters)) return readBucket(value);
  const kind = value.kind;
  if (typeof kind !== "string" || !KINDS.has(kind)) return null;
  return readClause(value, kind);
}

/** A bucket: how its filters are combined. */
function readBucket(value: Record<string, unknown>): FilterNode | null {
  const operator = value.operator;
  if (operator !== "AND" && operator !== "OR") return null;
  if (!Array.isArray(value.filters)) return null;
  const filters: FilterNode[] = [];
  for (const entry of value.filters) {
    const node = readNode(entry);
    if (node === null) return null;
    filters.push(node);
  }
  return { kind: "bucket", operator, filters };
}

/** A clause: what it compares, how, and against what. */
function readClause(value: Record<string, unknown>, kind: string): FilterClause | null {
  const operator = value.operator;
  if (typeof operator !== "string") return null;
  const comparison = value.value;
  if (kind === "creationTime") {
    return { kind: "creationTime", operator, value: comparison };
  }
  if (!isPropertyKind(kind)) return null;
  const propertyName = value.property_name;
  if (typeof propertyName !== "string" || propertyName.trim() === "") return null;
  const length = value.length === true;
  return {
    kind,
    propertyName: propertyName.trim(),
    operator,
    value: comparison,
    ...(length ? { length: true } : {}),
  };
}

/** The kinds a filter can have, as the model names them. */
const KINDS = new Set<string>(FILTER_KINDS);

/** Whether a kind is one of the kinds that name a property. */
function isPropertyKind(kind: string): kind is Exclude<FilterKind, "creationTime"> {
  return kind !== "creationTime" && KINDS.has(kind);
}
