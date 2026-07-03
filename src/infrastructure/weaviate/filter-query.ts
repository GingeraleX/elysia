/**
 * The Weaviate translation — the one place that knows the client's filter
 * language.
 *
 * The compiler produces a filter of this app's own shape, and this module is
 * where it becomes the client's `FilterValue`. The client is not reachable
 * from the compiler: the domain must not depend on the SDK, and a filter that
 * only the SDK can read cannot be checked, rendered or stored.
 *
 * The builder is a port rather than the SDK's own type, so the translation can
 * be exercised without a Weaviate cluster — and so the domain and the
 * infrastructure agree on one narrow surface instead of the whole builder.
 * The port is written in method syntax on purpose: the client's own builder
 * declares its filters as properties, and a method is the only shape the two
 * can agree on without a cast.
 */

import type { Filter, FilterValue as WeaviateFilterValue, WeaviateField } from "weaviate-client";
import type {
  CompiledClause,
  CompiledCreationTimeClause,
  CompiledFilter,
  FilterList,
  FilterValue,
} from "../../domain/retrieval/filter-compiler";

/** Rows as the client's filter builder sees them. */
type Row = Record<string, WeaviateField>;

/**
 * A filter on one property of the collection.
 *
 * The client's own builder, narrowed to the comparisons a compiled filter can
 * make. The client's builder satisfies this port as it stands, so the
 * translation needs no adapter and no cast.
 */
export interface PropertyFilterBuilder {
  isNull(value: boolean): WeaviateFilterValue;
  containsAny(value: FilterList): WeaviateFilterValue;
  containsAll(value: FilterList): WeaviateFilterValue;
  equal(value: FilterValue): WeaviateFilterValue;
  notEqual(value: FilterValue): WeaviateFilterValue;
  lessThan(value: number | Date): WeaviateFilterValue;
  lessOrEqual(value: number | Date): WeaviateFilterValue;
  greaterThan(value: number | Date): WeaviateFilterValue;
  greaterOrEqual(value: number | Date): WeaviateFilterValue;
  like(value: string): WeaviateFilterValue;
}

/**
 * A filter on when the record was created.
 *
 * The client compares the creation time against a moment, so a date it can
 * read — never a list, never a flag.
 */
export interface TimeFilterBuilder {
  equal(value: Date): WeaviateFilterValue;
  notEqual(value: Date): WeaviateFilterValue;
  lessThan(value: Date): WeaviateFilterValue;
  lessOrEqual(value: Date): WeaviateFilterValue;
  greaterThan(value: Date): WeaviateFilterValue;
  greaterOrEqual(value: Date): WeaviateFilterValue;
}

/**
 * The client's filter builder, as this translation needs it.
 *
 * A collection's own `filter` is this, so the caller hands the collection's
 * builder over and gets the filter back.
 */
export interface FilterBuilder {
  byProperty(name: string, length?: boolean): PropertyFilterBuilder;
  byCreationTime(): TimeFilterBuilder;
}

/**
 * The client's filter builder, as the translation needs it.
 *
 * The client declares its filters per property type, so the builder it hands
 * out is narrowed to the comparisons a compiled filter can make. Nothing is
 * cast: the port is written in method syntax because the client's own builder
 * declares its filters as properties, and a method is the only shape the two
 * can agree on without a cast.
 *
 * The list comparisons are the one place the client's shape needs help: it
 * infers the element type of a list from the list it is handed, and the
 * compiled filter's list is a union of array types — the strings of a text
 * property, the numbers of a number property. The union is spread into one
 * array so every element is kept and the client infers the union.
 */
export function weaviateFilterBuilder(filter: Filter<Row>): FilterBuilder {
  return {
    byProperty: (name, length) => {
      const builder = filter.byProperty(name, length);
      return {
        isNull: (value) => builder.isNull(value),
        containsAny: (value) => builder.containsAny(asList(value)),
        containsAll: (value) => builder.containsAll(asList(value)),
        equal: (value) => builder.equal(value),
        notEqual: (value) => builder.notEqual(value),
        lessThan: (value) => builder.lessThan(value),
        lessOrEqual: (value) => builder.lessOrEqual(value),
        greaterThan: (value) => builder.greaterThan(value),
        greaterOrEqual: (value) => builder.greaterOrEqual(value),
        like: (value) => builder.like(value),
      };
    },
    byCreationTime: () => {
      const time = filter.byCreationTime();
      return {
        equal: (value) => time.equal(value),
        notEqual: (value) => time.notEqual(value),
        lessThan: (value) => time.lessThan(value),
        lessOrEqual: (value) => time.lessOrEqual(value),
        greaterThan: (value) => time.greaterThan(value),
        greaterOrEqual: (value) => time.greaterOrEqual(value),
      };
    },
  };
}

/** One list of the values a filter compares, as one array. */
function asList(value: FilterList): (string | number | boolean | Date)[] {
  const list: (string | number | boolean | Date)[] = [];
  for (const item of value) list.push(item);
  return list;
}

/**
 * Turn a compiled filter into the client's filter.
 *
 * The compiled filter is already checked — every clause was compared against
 * the property it names and the operator it uses — so this is a translation
 * and not a decision.
 */
export function toWeaviateFilter(
  builder: FilterBuilder,
  filter: CompiledFilter,
): WeaviateFilterValue {
  switch (filter.kind) {
    case "and":
      return {
        operator: "And",
        value: null,
        filters: filter.filters.map((child) => toWeaviateFilter(builder, child)),
      };
    case "or":
      return {
        operator: "Or",
        value: null,
        filters: filter.filters.map((child) => toWeaviateFilter(builder, child)),
      };
    case "clause":
      return toWeaviateClause(builder, filter);
  }
}

/** Turn one compiled comparison into the client's comparison. */
function toWeaviateClause(builder: FilterBuilder, clause: CompiledClause): WeaviateFilterValue {
  if (isCreationTimeClause(clause)) {
    const time = builder.byCreationTime();
    switch (clause.operator) {
      case "equal":
        return time.equal(clause.value);
      case "lessThan":
        return time.lessThan(clause.value);
      case "lessOrEqual":
        return time.lessOrEqual(clause.value);
      case "greaterThan":
        return time.greaterThan(clause.value);
      case "greaterOrEqual":
        return time.greaterOrEqual(clause.value);
    }
  }
  const property = builder.byProperty(clause.target.name, clause.target.length);
  switch (clause.operator) {
    case "equal":
      return property.equal(clause.value);
    case "notEqual":
      return property.notEqual(clause.value);
    case "lessThan":
      return property.lessThan(clause.value);
    case "lessOrEqual":
      return property.lessOrEqual(clause.value);
    case "greaterThan":
      return property.greaterThan(clause.value);
    case "greaterOrEqual":
      return property.greaterOrEqual(clause.value);
    case "like":
      return property.like(clause.value);
    case "containsAny":
      return property.containsAny(clause.value);
    case "containsAll":
      return property.containsAll(clause.value);
    case "isNull":
      return property.isNull(clause.value);
  }
}

/**
 * Whether a comparison is against the record's creation time.
 *
 * The creation time is compared with a moment and a property is compared with
 * a value, so the two are told apart before either is built.
 */
function isCreationTimeClause(clause: CompiledClause): clause is CompiledCreationTimeClause {
  return clause.target.kind === "creationTime";
}
