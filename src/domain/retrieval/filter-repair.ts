/**
 * The filter repair — the fix upstream's `_reformat_incorrect_filters` (472)
 * makes before it builds a filter.
 *
 * Upstream's rule is narrow and it matters: an integer filter aimed at a
 * float property becomes a float filter, and a float filter aimed at an
 * integer property becomes an integer one. It is not a nicety. The filter that
 * reaches the database is built from the kind of the filter, so a filter of
 * the wrong kind compares the wrong way — and the mistake is one a language
 * model makes constantly, because it cannot see the schema.
 *
 * The repair walks nested buckets, because a filter buried three levels down
 * is exactly the one a language model gets wrong.
 *
 * A filter the repair cannot help is left exactly as it was. The compiler
 * refuses it afterwards, by name, and a refusal the caller can act on beats a
 * guess.
 */

import type { FilterKind, PropertyDataType } from "@enviria/contracts";
import type { FilterClause, FilterNode, PropertyTypes } from "./filter-model";

/**
 * Repair the filters that can be repaired.
 *
 * The result is a new list; a filter that needed no repair is the *same*
 * filter it was, not a copy of it, so a caller can tell "repaired" from
 * "already right" by identity alone.
 */
export function repairFilters(
  nodes: readonly FilterNode[],
  propertyTypes: PropertyTypes,
): FilterNode[] {
  return nodes.map((node) => repairNode(node, propertyTypes));
}

/** Repair one node, and everything inside it. */
function repairNode(node: FilterNode, propertyTypes: PropertyTypes): FilterNode {
  if (node.kind === "bucket") {
    const filters = node.filters.map((child) => repairNode(child, propertyTypes));
    const untouched = filters.every((child, index) => child === node.filters[index]);
    return untouched ? node : { ...node, filters };
  }
  return repairClause(node, propertyTypes);
}

/** Repair one clause: the kind of a filter, against the type of its property. */
function repairClause(clause: FilterClause, propertyTypes: PropertyTypes): FilterNode {
  if (clause.kind === "creationTime") return clause;
  const propertyType = propertyTypes[clause.propertyName];
  if (propertyType === undefined) return clause;
  const kind = repairedKind(clause.kind, propertyType);
  return kind === clause.kind ? clause : { ...clause, kind };
}

/**
 * The kind a filter should have, given the type of the property it names.
 *
 * Only the integer/number pair is repaired: they are the two kinds that
 * compare the same way, and a filter written as one of them against the other
 * is a slip rather than a different intention. An array property is left
 * alone — the length of an array is an integer, but the array itself is not.
 */
function repairedKind(kind: FilterKind, propertyType: PropertyDataType): FilterKind {
  if (propertyType === "number" && kind === "integer") return "number";
  if (propertyType === "int" && kind === "number") return "integer";
  return kind;
}
