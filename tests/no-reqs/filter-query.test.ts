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
 */
import { describe, expect, it } from "bun:test";
import type { FilterValue } from "weaviate-client";
import { compileFilters } from "../../src/domain/retrieval/filter-compiler";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";
import { toWeaviateFilter } from "../../src/infrastructure/weaviate/filter-query";
import type { FilterBuilder } from "../../src/infrastructure/weaviate/filter-query";

const SCHEMA: PropertyTypes = {
  amount: "int",
  price: "number",
  name: "text",
  tags: "text[]",
};

/** A builder that records what it was asked for, in the client's own shape. */
function fakeBuilder(): { builder: FilterBuilder; asked: string[] } {
  const asked: string[] = [];
  /**
   * The client asks for the length of a property by naming it `len(name)`, so
   * the fake does the same: a target that reads `len(tags)` is the target the
   * client itself would have built.
   */
  const property = (name: string, length: boolean) => {
    const path = length ? `len(${name})` : name;
    return {
      isNull: (value: boolean): FilterValue => ({
        operator: "IsNull",
        target: { property: path },
        value,
      }),
      containsAny: (value: readonly unknown[]): FilterValue => ({
        operator: "ContainsAny",
        target: { property: path },
        value,
      }),
      containsAll: (value: readonly unknown[]): FilterValue => ({
        operator: "ContainsAll",
        target: { property: path },
        value,
      }),
      equal: (value: unknown): FilterValue => ({
        operator: "Equal",
        target: { property: path },
        value,
      }),
      notEqual: (value: unknown): FilterValue => ({
        operator: "NotEqual",
        target: { property: path },
        value,
      }),
      lessThan: (value: number | Date): FilterValue => ({
        operator: "LessThan",
        target: { property: path },
        value,
      }),
      lessOrEqual: (value: number | Date): FilterValue => ({
        operator: "LessThanEqual",
        target: { property: path },
        value,
      }),
      greaterThan: (value: number | Date): FilterValue => ({
        operator: "GreaterThan",
        target: { property: path },
        value,
      }),
      greaterOrEqual: (value: number | Date): FilterValue => ({
        operator: "GreaterThanEqual",
        target: { property: path },
        value,
      }),
      like: (value: string): FilterValue => ({
        operator: "Like",
        target: { property: path },
        value,
      }),
    };
  };
  const builder: FilterBuilder = {
    byProperty: (name, length = false) => {
      asked.push(length ? `len(${name})` : name);
      return property(name, length);
    },
    byCreationTime: () => {
      asked.push("_creationTime");
      return {
        equal: (value: string | Date): FilterValue => ({
          operator: "Equal",
          target: { property: "_creationTime" },
          value,
        }),
        notEqual: (value: string | Date): FilterValue => ({
          operator: "NotEqual",
          target: { property: "_creationTime" },
          value,
        }),
        lessThan: (value: string | Date): FilterValue => ({
          operator: "LessThan",
          target: { property: "_creationTime" },
          value,
        }),
        lessOrEqual: (value: string | Date): FilterValue => ({
          operator: "LessThanEqual",
          target: { property: "_creationTime" },
          value,
        }),
        greaterThan: (value: string | Date): FilterValue => ({
          operator: "GreaterThan",
          target: { property: "_creationTime" },
          value,
        }),
        greaterOrEqual: (value: string | Date): FilterValue => ({
          operator: "GreaterThanEqual",
          target: { property: "_creationTime" },
          value,
        }),
      };
    },
  };
  return { builder, asked };
}

/** The compiled filter of one clause, or a failure the test cannot use. */
function compiledOf(clause: Parameters<typeof compileFilters>[0][number]): FilterValue {
  const result = compileFilters([clause], SCHEMA);
  if (!result.ok || !result.filter) throw new Error("the clause did not compile");
  const { builder } = fakeBuilder();
  return toWeaviateFilter(builder, result.filter);
}

describe("the Weaviate filter", () => {
  it("translates a clause into the client's own filter", () => {
    expect(
      compiledOf({ kind: "integer", propertyName: "amount", operator: ">", value: 500 }),
    ).toEqual({
      operator: "GreaterThan",
      target: { property: "amount" },
      value: 500,
    });
  });

  it("asks the client for the length of an array property", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "tags", operator: ">", value: 2, length: true }],
      SCHEMA,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || !result.filter) return;
    const { builder, asked } = fakeBuilder();
    const filter = toWeaviateFilter(builder, result.filter);
    expect(asked).toEqual(["len(tags)"]);
    // The client names the length as the property path, so the filter that
    // comes back says `len(tags)` and not `tags`.
    expect(filter).toEqual({
      operator: "GreaterThan",
      target: { property: "len(tags)" },
      value: 2,
    });
  });

  it("translates a creation time into the client's own filter", () => {
    expect(compiledOf({ kind: "creationTime", operator: ">", value: "2024-01-01" })).toEqual({
      operator: "GreaterThan",
      target: { property: "_creationTime" },
      value: new Date("2024-01-01T00:00:00.000Z"),
    });
  });

  it("translates a list filter into the client's own filter", () => {
    expect(
      compiledOf({
        kind: "list",
        propertyName: "tags",
        operator: "CONTAINS_ANY",
        value: ["a", "b"],
      }),
    ).toEqual({
      operator: "ContainsAny",
      target: { property: "tags" },
      value: ["a", "b"],
    });
  });

  it("combines the clauses of a bucket with the client's own and", () => {
    const result = compileFilters(
      [
        {
          kind: "bucket",
          operator: "AND",
          filters: [
            { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
            { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
          ],
        },
      ],
      SCHEMA,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || !result.filter) return;
    const { builder } = fakeBuilder();
    expect(toWeaviateFilter(builder, result.filter)).toEqual({
      operator: "And",
      value: null,
      filters: [
        { operator: "GreaterThan", target: { property: "amount" }, value: 500 },
        { operator: "Equal", target: { property: "name" }, value: "Acme" },
      ],
    });
  });
});
