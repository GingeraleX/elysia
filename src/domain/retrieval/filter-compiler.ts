/**
 * The filter compiler — the table that says what every kind of filter becomes.
 *
 * This is upstream's `_build_single_filter` (658), `_build_filter_bucket` (739)
 * and `_build_filters` (770), written as one case per (kind × operator)
 * combination because that is the shape of the thing being ported: upstream
 * declares the legal operators per filter kind in a Pydantic `Literal`, so a
 * combination upstream cannot express must be refused here too.
 *
 * The compiler is *total*. It never throws and it never guesses:
 *
 *   - an operator it does not know is refused by name;
 *   - a property the schema does not have is refused by name;
 *   - an operator a kind does not allow is refused;
 *   - a value that does not fit the property is refused with both types;
 *   - a date it cannot read is refused as a date.
 *
 * A refusal is a value, not an exception: the caller can show it, log it, or
 * fall back to a search without a filter — and a caller that cannot make that
 * choice has nothing to catch.
 *
 * The compiler knows nothing about Weaviate. It produces a filter of this
 * app's own shape, and the infrastructure turns that into the client's.
 */

import {
  FILTER_LENGTH_KINDS,
  type FilterKind,
  type PropertyDataType,
  type SearchType,
  type SortDirection,
} from "@enviria/contracts";
import { repairFilters } from "./filter-repair";
import type {
  CreationTimeClause,
  FilterClause,
  FilterNode,
  PropertyClause,
  PropertyTypes,
} from "./filter-model";

/** A single value a filter compares against. */
export type FilterScalar = string | number | boolean | Date;

/** A list of values a filter compares against. */
export type FilterList = string[] | number[] | boolean[] | Date[];

/** What a filter compares against: one value, or a list of them. */
export type FilterValue = FilterScalar | FilterList;

/** What a comparison is against: a property of the collection. */
export interface CompiledPropertyTarget {
  readonly kind: "property";
  readonly name: string;
  readonly length: boolean;
}

/** What a comparison is against: the record's creation time. */
export interface CompiledCreationTimeTarget {
  readonly kind: "creationTime";
}

/** What a clause compares: a property, or the record's creation time. */
export type CompiledTarget = CompiledPropertyTarget | CompiledCreationTimeTarget;

/**
 * One compiled comparison against a property.
 *
 * A union over the operator, not one shape with a loose value: the value of a
 * comparison is checked against the operator that reads it, so a filter that
 * compares a text with "less than" cannot be built in the first place.
 */
export type CompiledPropertyClause =
  | {
      readonly kind: "clause";
      readonly target: CompiledPropertyTarget;
      readonly operator: "equal" | "notEqual";
      readonly value: FilterValue;
    }
  | {
      readonly kind: "clause";
      readonly target: CompiledPropertyTarget;
      readonly operator: "lessThan" | "lessOrEqual" | "greaterThan" | "greaterOrEqual";
      readonly value: number | Date;
    }
  | {
      readonly kind: "clause";
      readonly target: CompiledPropertyTarget;
      readonly operator: "like";
      readonly value: string;
    }
  | {
      readonly kind: "clause";
      readonly target: CompiledPropertyTarget;
      readonly operator: "containsAny" | "containsAll";
      readonly value: FilterList;
    }
  | {
      readonly kind: "clause";
      readonly target: CompiledPropertyTarget;
      readonly operator: "isNull";
      readonly value: boolean;
    };

/**
 * One compiled comparison against the record's creation time.
 *
 * The creation time is compared with a moment and never with a list or a
 * flag, so its comparison is a shape of its own.
 */
export interface CompiledCreationTimeClause {
  readonly kind: "clause";
  readonly target: CompiledCreationTimeTarget;
  readonly operator: "equal" | "lessThan" | "lessOrEqual" | "greaterThan" | "greaterOrEqual";
  readonly value: Date;
}

/** One compiled comparison. */
export type CompiledClause = CompiledPropertyClause | CompiledCreationTimeClause;

/** A compiled filter: clauses, and how they are combined. */
export type CompiledFilter =
  | { readonly kind: "and"; readonly filters: readonly CompiledFilter[] }
  | { readonly kind: "or"; readonly filters: readonly CompiledFilter[] }
  | CompiledClause;

/** The operators a compiled filter can use. */
export type CompiledOperator = CompiledClause["operator"];

/**
 * Why a filter was refused.
 *
 * A fact rather than a sentence: the caller renders it in its own language,
 * so the compiler carries what went wrong and not the phrasing.
 */
export type FilterCompileError =
  /** The schema has no such property. */
  | { readonly kind: "unknownProperty"; readonly property: string }
  /** The operator is not one this app knows. */
  | { readonly kind: "unknownOperator"; readonly operator: string }
  /** The operator is known, but this kind of filter does not allow it. */
  | { readonly kind: "operatorNotAllowed"; readonly operator: string; readonly clause: FilterKind }
  /** The filter does not fit the property, or the value does not fit the filter. */
  | {
      readonly kind: "typeMismatch";
      readonly property: string;
      readonly expected: string;
      readonly received: string;
    }
  /** The date could not be read. */
  | { readonly kind: "invalidDate"; readonly value: string };

/** What the compiler made of a filter: a filter, or a reason there is none. */
export type CompileResult =
  | {
      readonly ok: true;
      /** The filter to run, or `null` when there was nothing to filter by. */
      readonly filter: CompiledFilter | null;
      /** The filters as they were repaired — what the display shows. */
      readonly clauses: readonly FilterNode[];
    }
  | { readonly ok: false; readonly error: FilterCompileError };

/** The operators a compiled comparison against a property can use. */
export type PropertyOperator = Exclude<CompiledOperator, "isNull">;

/**
 * How a search ranks its results.
 *
 * The vocabulary lives in the contracts, because the trace carries it and the
 * reader renders it — a second spelling here would be a second spelling the
 * reader could not read.
 */
export type { SearchType };

/** How a search asks to be ordered. */
export interface SortBy {
  readonly propertyName: string;
  readonly direction: SortDirection;
}

/** A sort the client can apply. */
export interface CompiledSort {
  readonly property: string;
  readonly ascending: boolean;
}

/**
 * What each operator is called once compiled.
 *
 * Upstream's operators, in the client's own names. The table is the whole
 * vocabulary: an operator that is not in it does not exist.
 */
const OPERATORS: Readonly<Record<string, CompiledOperator>> = {
  "=": "equal",
  "!=": "notEqual",
  "<": "lessThan",
  "<=": "lessOrEqual",
  ">": "greaterThan",
  ">=": "greaterOrEqual",
  LIKE: "like",
  CONTAINS_ANY: "containsAny",
  CONTAINS_ALL: "containsAll",
  IS_NULL: "isNull",
};

/**
 * The operators each kind of filter allows.
 *
 * Upstream's Pydantic literals, one per kind. A combination that is not
 * listed cannot be written upstream, so it cannot be written here either.
 */
const ALLOWED_OPERATORS: Readonly<Record<FilterKind, readonly string[]>> = {
  integer: ["=", "!=", "<", ">", "<=", ">=", "IS_NULL"],
  number: ["=", "!=", "<", ">", "<=", ">=", "IS_NULL"],
  text: ["=", "!=", "LIKE", "IS_NULL"],
  boolean: ["=", "!=", "IS_NULL"],
  date: ["=", "!=", "<", ">", "<=", ">=", "IS_NULL"],
  list: ["=", "!=", "CONTAINS_ANY", "CONTAINS_ALL", "IS_NULL"],
  creationTime: ["=", "<", ">", "<=", ">="],
};

/**
 * Compile a filter.
 *
 * The filters are repaired first — an integer filter on a number property is
 * a slip, not a different intention — and the repaired filters are handed
 * back with the result, because they are what the display shows and what the
 * turn's trace carries.
 */
export function compileFilters(
  nodes: readonly FilterNode[],
  propertyTypes: PropertyTypes,
): CompileResult {
  const clauses = repairFilters(nodes, propertyTypes);
  const compiled: CompiledFilter[] = [];
  for (const node of clauses) {
    const result = compileNode(node, propertyTypes);
    if (!result.ok) return { ok: false, error: result.error };
    compiled.push(result.filter);
  }
  if (compiled.length === 0) return { ok: true, filter: null, clauses };
  const only = compiled[0];
  if (compiled.length === 1 && only !== undefined) return { ok: true, filter: only, clauses };
  return { ok: true, filter: { kind: "and", filters: compiled }, clauses };
}

/**
 * The sort of a search.
 *
 * Upstream sorts a filter-only search and nothing else (647): a search that
 * ranks by relevance has an order of its own, and a sort on top of it would
 * either be ignored or quietly change what "relevant" means.
 */
export function compileSort(sort: SortBy | undefined, searchType: SearchType): CompiledSort | null {
  if (sort === undefined || searchType !== "filterOnly") return null;
  return { property: sort.propertyName, ascending: sort.direction === "ascending" };
}

/** The result of compiling one node. */
type NodeResult =
  | { readonly ok: true; readonly filter: CompiledFilter }
  | { readonly ok: false; readonly error: FilterCompileError };

/** Compile one node: a clause, or a bucket of clauses. */
function compileNode(node: FilterNode, propertyTypes: PropertyTypes): NodeResult {
  if (node.kind !== "bucket") return compileClause(node, propertyTypes);
  const filters: CompiledFilter[] = [];
  for (const child of node.filters) {
    const result = compileNode(child, propertyTypes);
    if (!result.ok) return result;
    filters.push(result.filter);
  }
  return { ok: true, filter: { kind: node.operator === "AND" ? "and" : "or", filters } };
}

/** Compile one clause: what it compares, how, and against what. */
function compileClause(clause: FilterClause, propertyTypes: PropertyTypes): NodeResult {
  const operator = OPERATORS[clause.operator];
  if (operator === undefined) {
    return { ok: false, error: { kind: "unknownOperator", operator: clause.operator } };
  }
  if (!ALLOWED_OPERATORS[clause.kind].includes(clause.operator)) {
    return {
      ok: false,
      error: { kind: "operatorNotAllowed", operator: clause.operator, clause: clause.kind },
    };
  }
  if (clause.kind === "creationTime") return compileCreationTime(clause, operator);
  return compilePropertyClause(clause, operator, propertyTypes);
}

/**
 * Compile one clause against a property of the collection.
 *
 * The property is looked up first: a filter on a property the schema does not
 * have cannot be checked against anything, so it is refused before its value
 * is read.
 */
function compilePropertyClause(
  clause: PropertyClause,
  operator: CompiledOperator,
  propertyTypes: PropertyTypes,
): NodeResult {
  const propertyType = propertyTypes[clause.propertyName];
  if (propertyType === undefined) {
    return { ok: false, error: { kind: "unknownProperty", property: clause.propertyName } };
  }
  if (!propertyAccepts(clause, propertyType)) {
    return { ok: false, error: propertyMismatch(clause, propertyType) };
  }
  const target: CompiledPropertyTarget = {
    kind: "property",
    name: clause.propertyName,
    length: keepsLength(clause),
  };
  if (operator === "isNull") return nullClause(clause, target);
  const value = clauseValue(clause, propertyType);
  if (!value.ok) return value;
  return buildPropertyClause(operator, target, value.value, clause.propertyName, propertyType);
}

/**
 * The comparison that asks whether a property has a value.
 *
 * The value of an "is null" filter is a flag rather than a value of the
 * property's own type: it says whether to look for the absence or for the
 * presence, so it is a flag in every kind.
 */
function nullClause(clause: PropertyClause, target: CompiledPropertyTarget): NodeResult {
  if (typeof clause.value !== "boolean") {
    return { ok: false, error: mismatch(clause.propertyName, "boolean", typeName(clause.value)) };
  }
  return { ok: true, filter: { kind: "clause", target, operator: "isNull", value: clause.value } };
}

/**
 * Compile a comparison against the record's creation time.
 *
 * The creation time is compared with a moment and never with a list or a
 * flag, so its comparison is a shape of its own.
 */
function compileCreationTime(clause: CreationTimeClause, operator: CompiledOperator): NodeResult {
  const instant = parseInstant(clause.value);
  if (instant === null) {
    return { ok: false, error: { kind: "invalidDate", value: String(clause.value) } };
  }
  const target: CompiledCreationTimeTarget = { kind: "creationTime" };
  switch (operator) {
    case "equal":
    case "lessThan":
    case "lessOrEqual":
    case "greaterThan":
    case "greaterOrEqual":
      return { ok: true, filter: { kind: "clause", target, operator, value: instant } };
    default:
      return {
        ok: false,
        error: { kind: "operatorNotAllowed", operator: clause.operator, clause: "creationTime" },
      };
  }
}

/**
 * Build the comparison, once the value is known to fit the operator.
 *
 * The value is checked against the operator here rather than earlier because
 * the operator is what decides what fits: a text fits "equal", a number fits
 * "greater than", a list fits "contains any".
 */
function buildPropertyClause(
  operator: PropertyOperator,
  target: CompiledPropertyTarget,
  value: FilterValue,
  property: string,
  expected: string,
): NodeResult {
  switch (operator) {
    case "like": {
      if (typeof value !== "string") {
        return { ok: false, error: mismatch(property, expected, typeName(value)) };
      }
      return { ok: true, filter: { kind: "clause", target, operator, value } };
    }
    case "containsAny":
    case "containsAll": {
      if (!isFilterList(value)) {
        return { ok: false, error: mismatch(property, expected, typeName(value)) };
      }
      return { ok: true, filter: { kind: "clause", target, operator, value } };
    }
    case "lessThan":
    case "lessOrEqual":
    case "greaterThan":
    case "greaterOrEqual": {
      if (typeof value === "number" || value instanceof Date) {
        return { ok: true, filter: { kind: "clause", target, operator, value } };
      }
      return { ok: false, error: mismatch(property, expected, typeName(value)) };
    }
    case "equal":
    case "notEqual":
      return { ok: true, filter: { kind: "clause", target, operator, value } };
  }
}

/** The result of checking a clause's value against the kind of its filter. */
type ValueResult =
  | { readonly ok: true; readonly value: FilterValue }
  | { readonly ok: false; readonly error: FilterCompileError };

/**
 * The value of a clause, as the kind of the filter requires it.
 *
 * This is where the coercions live: an integer property given a float loses
 * its decimals, a date becomes an instant, a list keeps only the values the
 * property can hold.
 */
function clauseValue(clause: PropertyClause, propertyType: PropertyDataType): ValueResult {
  const value = clause.value;
  if (keepsLength(clause)) return lengthValue(clause, value);
  switch (clause.kind) {
    case "integer": {
      if (typeof value === "number") return { ok: true, value: Math.trunc(value) };
      break;
    }
    case "number": {
      if (typeof value === "number") return { ok: true, value };
      break;
    }
    case "text": {
      if (typeof value === "string") return { ok: true, value };
      break;
    }
    case "boolean": {
      if (typeof value === "boolean") return { ok: true, value };
      break;
    }
    case "date": {
      return dateValue(clause, propertyType, value);
    }
    case "list": {
      const list = listValue(value, propertyType);
      if (list !== null) return { ok: true, value: list };
      break;
    }
  }
  return {
    ok: false,
    error: {
      kind: "typeMismatch",
      property: clause.propertyName,
      expected: propertyType,
      received: typeName(value),
    },
  };
}

/**
 * The value of a filter that compares a length: a number.
 *
 * The length of a property is a whole number, so a float given to an integer
 * filter loses its decimals, and a value that is not a number is refused
 * rather than measured.
 */
function lengthValue(clause: PropertyClause, value: unknown): ValueResult {
  if (typeof value !== "number") {
    return { ok: false, error: mismatch(clause.propertyName, "int", typeName(value)) };
  }
  return { ok: true, value: clause.kind === "integer" ? Math.trunc(value) : value };
}

/**
 * The value of a date filter: a moment.
 *
 * A date is written as a text and read as a moment here. A text that is not a
 * date is refused as a date rather than as a text, because the filter asked
 * for a date.
 */
function dateValue(
  clause: PropertyClause,
  propertyType: PropertyDataType,
  value: unknown,
): ValueResult {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? { ok: false, error: { kind: "invalidDate", value: String(value) } }
      : { ok: true, value };
  }
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, error: { kind: "invalidDate", value } };
    }
    return { ok: true, value: parsed };
  }
  return {
    ok: false,
    error: {
      kind: "typeMismatch",
      property: clause.propertyName,
      expected: propertyType,
      received: typeName(value),
    },
  };
}

/**
 * Whether a filter can compare a property.
 *
 * A filter that keeps its length compares the *length* of the property, so it
 * needs an array to measure and nothing else will do. Every other filter
 * compares the property itself, so the property's own type has to fit the
 * filter's kind: an array property is compared by its elements, so a text
 * filter fits a text array, and a list filter needs an array to compare.
 */
function propertyAccepts(clause: PropertyClause, propertyType: PropertyDataType): boolean {
  if (keepsLength(clause)) return propertyType.endsWith("[]");
  switch (clause.kind) {
    case "integer":
      return propertyType === "int" || propertyType === "int[]";
    case "number":
      return propertyType === "number" || propertyType === "number[]";
    case "text":
      return propertyType === "text" || propertyType === "text[]";
    case "boolean":
      return propertyType === "boolean" || propertyType === "boolean[]";
    case "date":
      return propertyType === "date" || propertyType === "date[]";
    case "list":
      return propertyType.endsWith("[]");
  }
}

/**
 * The refusal of a filter that does not fit its property.
 *
 * A filter that keeps its length wanted an array and did not get one; every
 * other filter wanted the property's own type and got a filter of another
 * kind.
 */
function propertyMismatch(
  clause: PropertyClause,
  propertyType: PropertyDataType,
): FilterCompileError {
  if (keepsLength(clause)) {
    return mismatch(clause.propertyName, `${propertyType}[]`, propertyType);
  }
  return mismatch(clause.propertyName, propertyType, clause.kind);
}

/**
 * The list a filter compares, keeping only the values the property can hold.
 *
 * A list of the wrong values is not a list of nothing: it is a list the
 * property cannot answer, and the caller is told so by name.
 */
function listValue(value: unknown, propertyType: PropertyDataType): FilterList | null {
  if (!Array.isArray(value)) return null;
  const items: unknown[] = value;
  switch (propertyType) {
    case "text[]": {
      const texts = items.filter(isString);
      return texts.length === items.length ? texts : null;
    }
    case "int[]":
    case "number[]": {
      const numbers = items.filter(isNumber);
      return numbers.length === items.length ? numbers : null;
    }
    case "boolean[]": {
      const flags = items.filter(isBoolean);
      return flags.length === items.length ? flags : null;
    }
    case "date[]": {
      const dates = items.filter(isDate);
      return dates.length === items.length ? dates : null;
    }
    default:
      return null;
  }
}

/**
 * Whether a clause compares the length of its property.
 *
 * Only the kinds that have a length to compare, and only when the filter
 * asked for it.
 */
function keepsLength(clause: PropertyClause): boolean {
  return clause.length === true && FILTER_LENGTH_KINDS.includes(clause.kind);
}

/** Whether a value is a list of values a filter can compare. */
function isFilterList(value: FilterValue): value is FilterList {
  return Array.isArray(value);
}

/** Read a date, or nothing. */
function parseInstant(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** A refusal: the property, the type it wanted, the type it got. */
function mismatch(property: string, expected: string, received: string): FilterCompileError {
  return { kind: "typeMismatch", property, expected, received };
}

/**
 * The name of a value's type, in the vocabulary the refusals are written in.
 *
 * A list is named after its first element, which is enough to say what went
 * wrong without claiming more than the value carries.
 */
function typeName(value: unknown): string {
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (value instanceof Date) return "date";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const first = items[0];
    return first === undefined ? "array" : `${typeName(first)}[]`;
  }
  return "object";
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isDate(value: unknown): value is Date {
  return value instanceof Date;
}
