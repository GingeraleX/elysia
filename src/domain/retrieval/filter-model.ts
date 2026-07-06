/**
 * The filter AST — what a filter is before anything knows how to run it.
 *
 * A filter arrives from somewhere untrusted: a language model writes it, a
 * tenant's preset carries it, a request body holds it. So the AST is written
 * to be *representable*, not to be correct:
 *
 *   - the operator is a plain string, because an operator this app does not
 *     know has to be expressible in order to be refused by name;
 *   - the value is `unknown`, because a value of the wrong type has to be
 *     expressible in order to be refused with a type;
 *   - the kind is the filter's own, not the property's, because the two can
 *     disagree — and disagreeing is what the repair exists to fix.
 *
 * The AST knows nothing about Weaviate. The compiler turns it into a filter
 * the database understands; the display turns it into text a reader
 * understands. Both live outside this module, so the vocabulary of a filter
 * stays in one place.
 */

import type { FilterKind, PropertyDataType } from "@enviria/contracts";

/**
 * The property types of one collection, by property name.
 *
 * The compiler needs to know what a property is before it can honour a filter
 * on it, and the schema is the only place that knows.
 */
export type PropertyTypes = Readonly<Record<string, PropertyDataType>>;

/**
 * A filter on one property.
 *
 * `length` asks for the length of the property rather than its value. It is
 * optional because most filters do not ask for it.
 */
export interface PropertyClause {
  /** The kind of filter this is. */
  readonly kind: Exclude<FilterKind, "creationTime">;
  /** The property the filter compares. */
  readonly propertyName: string;
  /** The operator, in the filter's own vocabulary. */
  readonly operator: string;
  /** What the filter compares against. */
  readonly value: unknown;
  /** Whether the filter compares the length of the property. */
  readonly length?: boolean;
}

/**
 * A filter on when the record was created.
 *
 * Not on a property: the creation time is the database's own, and no
 * collection declares it.
 */
export interface CreationTimeClause {
  readonly kind: "creationTime";
  /** The operator, in the filter's own vocabulary. */
  readonly operator: string;
  /** What the filter compares against. */
  readonly value: unknown;
}

/** A filter that compares one thing with one value. */
export type FilterClause = PropertyClause | CreationTimeClause;

/**
 * A group of filters, combined.
 *
 * Buckets nest: a bucket may hold other buckets, which is how a filter says
 * "this, or that, and also this".
 */
export interface FilterBucket {
  readonly kind: "bucket";
  /** How the filters of the bucket are combined. */
  readonly operator: "AND" | "OR";
  /** The filters the bucket combines. */
  readonly filters: readonly FilterNode[];
}

/** Anything a filter can be made of. */
export type FilterNode = FilterClause | FilterBucket;
