/**
 * The filter display — what a filter looks like when it is shown.
 *
 * This is upstream's `_build_filter_string` (1175), reproduced byte for byte:
 * the same filter, in the same words, in the same shape. A reader who has
 * seen a filter written by upstream reads this one the same way.
 *
 * The display renders the *AST*, not the compiled filter, and the difference
 * matters. The compiled filter holds the coerced values — a date that became
 * an instant, an integer that lost its decimals — while the AST holds what was
 * asked for. Upstream shows what was asked for too, and a panel that showed
 * the coerced form would show a filter the turn never wrote.
 *
 * The text is a *view*, never a source of truth: nothing reads it back. The
 * compiled filter is what runs.
 */

import {
  FILTER_LENGTH_KINDS,
  type AppliedFilter,
  type AppliedFilterClause,
} from "@enviria/contracts";
import type { FilterClause, FilterNode } from "./filter-model";

/**
 * The method each operator is written as.
 *
 * Upstream's spelling, because the text is meant to be recognisable: a filter
 * written by upstream and a filter written here read the same.
 */
const OPERATOR_METHODS: Readonly<Record<string, string>> = {
  "=": "equal",
  "!=": "not_equal",
  ">": "greater_than",
  "<": "less_than",
  ">=": "greater_or_equal",
  "<=": "less_or_equal",
  LIKE: "like",
  CONTAINS_ANY: "contains_any",
  CONTAINS_ALL: "contains_all",
  IS_NULL: "is_none",
};

/**
 * The filter as it reads, or `null` when there is no filter.
 *
 * `null` means "no filter at all", which is not the same as a filter that
 * matches nothing: an empty filter set searches everything.
 */
export function describeFilter(nodes: readonly FilterNode[]): string | null {
  if (nodes.length === 0) return null;
  const rendered = nodes.map(renderNode);
  const only = rendered[0];
  if (rendered.length === 1 && only !== undefined) return only;
  return `Filter.all_of([\n    ${rendered.join(",\n    ")}\n])`;
}

/**
 * The filter as the trace carries it: how it reads, and what it compares.
 *
 * Two views of one filter, because a reader asks for both: the text is the form
 * they recognise, and the clauses are the facts they can reason about without
 * taking the text apart again.
 *
 * The view is of the filter *as it was asked for* — the values are the ones it
 * was written with, not the ones the compiler coerced them into. A date
 * written as `2024-01-01` reads as `2024-01-01`, the way the filter that ran
 * was written, and the way upstream shows it.
 *
 * `null` for a filter set that is empty: a turn that filtered nothing has no
 * filter, and that is not the same as a filter that matched nothing.
 */
export function appliedFilter(nodes: readonly FilterNode[]): AppliedFilter | null {
  const text = describeFilter(nodes);
  if (text === null) return null;
  return { text, clauses: clausesOf(nodes) };
}

/** Every clause of a filter, in the order the filter applied them. */
function clausesOf(nodes: readonly FilterNode[]): AppliedFilterClause[] {
  return nodes.flatMap((node) =>
    node.kind === "bucket" ? clausesOf(node.filters) : [clauseOf(node)],
  );
}

/**
 * One clause as a fact: what it compared, how, and against what.
 *
 * The creation time names no property — it is the database's own, and no
 * collection declares it.
 */
function clauseOf(clause: FilterClause): AppliedFilterClause {
  const property = clause.kind === "creationTime" ? undefined : clause.propertyName;
  const value = clause.value;
  return {
    operator: clause.operator,
    ...(property !== undefined ? { property } : {}),
    ...(showsLength(clause) ? { length: true } : {}),
    ...(value !== undefined ? { value } : {}),
  };
}

/**
 * How many clauses a filter holds.
 *
 * The clauses, not the nodes: a bucket is not a comparison, it is a way of
 * combining comparisons.
 */
export function countClauses(nodes: readonly FilterNode[]): number {
  return nodes.reduce(
    (total, node) => total + (node.kind === "bucket" ? countClauses(node.filters) : 1),
    0,
  );
}

/**
 * Render one node: a clause, or a bucket of clauses.
 *
 * A nested bucket is joined verbatim, exactly as upstream joins it — the
 * inner filters sit at the outer indent rather than being re-indented. It
 * reads oddly, and it is reproduced on purpose: a filter that reads the same
 * here as it does there is worth more than one that reads a little better.
 */
function renderNode(node: FilterNode): string {
  if (node.kind !== "bucket") return renderClause(node);
  const rendered = node.filters.map(renderNode).join(",\n    ");
  const bucket = node.operator === "AND" ? "all_of" : "any_of";
  return `Filter.${bucket}([\n    ${rendered}\n])`;
}

/** Render one clause: what it compares, how, and against what. */
function renderClause(clause: FilterClause): string {
  const method = methodName(clause.operator);
  const value = renderValue(clause.value);
  if (clause.kind === "creationTime") return `Filter.by_creation_time().${method}(${value})`;
  const target = showsLength(clause)
    ? `Filter.by_property('${clause.propertyName}', length=True)`
    : `Filter.by_property('${clause.propertyName}')`;
  return `${target}.${method}(${value})`;
}

/**
 * The method an operator is written as.
 *
 * An operator this app does not know is written as itself: the compiler
 * refuses such a filter by name before it is ever displayed, so the fallback
 * is only there to keep the display total.
 */
function methodName(operator: string): string {
  return OPERATOR_METHODS[operator] ?? operator;
}

/** Whether a clause compares the length of its property. */
function showsLength(clause: FilterClause): boolean {
  if (clause.kind === "creationTime") return false;
  return clause.length === true && FILTER_LENGTH_KINDS.includes(clause.kind);
}

/**
 * Render a value the way the filter reads.
 *
 * The forms are the ones the filter's own vocabulary uses: a text in single
 * quotes, a flag as a word, a number as a number, a list as a list of its
 * own elements.
 */
function renderValue(value: unknown): string {
  if (typeof value === "string") return quoted(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (value instanceof Date) return quoted(value.toISOString());
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return `[${items.map(renderValue).join(", ")}]`;
  }
  return "None";
}

/**
 * Quote a text the way the filter reads.
 *
 * A text that carries a single quote is quoted with double quotes, so the
 * quote inside it does not have to be escaped.
 */
function quoted(text: string): string {
  return text.includes("'") && !text.includes('"') ? `"${text}"` : `'${text}'`;
}
