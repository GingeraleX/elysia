/**
 * The client's filter builder, as a double.
 *
 * Two modules hand a filter to the client: the search and the aggregation. The
 * client's builder is a tree of small closures, and the double that stands in
 * for it is the same tree both times — so it is written once, here, rather than
 * copied into each test with its own idea of what a filter looks like.
 */

/** A filter as the client builds it. */
export interface FakeFilterValue {
  operator: string;
  value?: unknown;
  target?: { property: string; length?: boolean };
}

/** The client's filter on one property. */
export function propertyFilter(property: string, length?: boolean) {
  const target = { property, ...(length === undefined ? {} : { length }) };
  return {
    isNull: (value: boolean): FakeFilterValue => ({ operator: "IsNull", value, target }),
    containsAny: (value: unknown): FakeFilterValue => ({ operator: "ContainsAny", value, target }),
    containsAll: (value: unknown): FakeFilterValue => ({ operator: "ContainsAll", value, target }),
    equal: (value: unknown): FakeFilterValue => ({ operator: "Equal", value, target }),
    notEqual: (value: unknown): FakeFilterValue => ({ operator: "NotEqual", value, target }),
    lessThan: (value: unknown): FakeFilterValue => ({ operator: "LessThan", value, target }),
    lessOrEqual: (value: unknown): FakeFilterValue => ({
      operator: "LessThanEqual",
      value,
      target,
    }),
    greaterThan: (value: unknown): FakeFilterValue => ({ operator: "GreaterThan", value, target }),
    greaterOrEqual: (value: unknown): FakeFilterValue => ({
      operator: "GreaterThanEqual",
      value,
      target,
    }),
    like: (value: unknown): FakeFilterValue => ({ operator: "Like", value, target }),
  };
}

/** The client's filter on the creation time. */
export function timeFilter() {
  return {
    equal: (value: Date): FakeFilterValue => ({ operator: "Equal", value }),
    notEqual: (value: Date): FakeFilterValue => ({ operator: "NotEqual", value }),
    lessThan: (value: Date): FakeFilterValue => ({ operator: "LessThan", value }),
    lessOrEqual: (value: Date): FakeFilterValue => ({ operator: "LessThanEqual", value }),
    greaterThan: (value: Date): FakeFilterValue => ({ operator: "GreaterThan", value }),
    greaterOrEqual: (value: Date): FakeFilterValue => ({ operator: "GreaterThanEqual", value }),
  };
}
