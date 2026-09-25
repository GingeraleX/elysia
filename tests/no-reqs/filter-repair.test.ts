/**
 * The filter repair — the fix upstream's `_reformat_incorrect_filters` (472)
 * makes before it builds a filter.
 *
 * Upstream's rule: an integer filter aimed at a float property becomes a float
 * filter, and a float filter aimed at an integer property becomes an integer
 * one. It is not a nicety — the filter that reaches Weaviate is built from the
 * kind of the filter, so a filter of the wrong kind compares the wrong way.
 *
 * The repair walks nested buckets, because a filter buried three levels down
 * is exactly the one a language model gets wrong.
 */
import { describe, expect, it } from "bun:test";
import { repairFilters } from "../../src/domain/retrieval/filter-repair";
import type { FilterNode, PropertyTypes } from "../../src/domain/retrieval/filter-model";

const SCHEMA: PropertyTypes = {
  amount: "int",
  price: "number",
  name: "text",
};

describe("the filter repair", () => {
  it("turns an integer filter on a number property into a number filter", () => {
    const repaired = repairFilters(
      [{ kind: "integer", propertyName: "price", operator: ">", value: 10 }],
      SCHEMA,
    );
    expect(repaired[0]?.kind).toBe("number");
  });

  it("turns a number filter on an integer property into an integer filter", () => {
    const repaired = repairFilters(
      [{ kind: "number", propertyName: "amount", operator: ">", value: 10 }],
      SCHEMA,
    );
    expect(repaired[0]?.kind).toBe("integer");
  });

  it("repairs a bucket nested in a bucket", () => {
    const nested: FilterNode = {
      kind: "bucket",
      operator: "AND",
      filters: [
        {
          kind: "bucket",
          operator: "OR",
          filters: [{ kind: "integer", propertyName: "price", operator: ">", value: 10 }],
        },
      ],
    };
    const repaired = repairFilters([nested], SCHEMA);
    const outer = repaired[0];
    expect(outer?.kind).toBe("bucket");
    if (outer?.kind !== "bucket") return;
    const inner = outer.filters[0];
    expect(inner?.kind).toBe("bucket");
    if (inner?.kind !== "bucket") return;
    expect(inner.filters[0]?.kind).toBe("number");
  });

  it("leaves a correct filter untouched", () => {
    const clause = { kind: "integer", propertyName: "amount", operator: ">", value: 10 } as const;
    const repaired = repairFilters([clause], SCHEMA);
    expect(repaired[0]).toBe(clause);
  });

  it("leaves a filter on a property it knows nothing about alone", () => {
    const clause = { kind: "integer", propertyName: "missing", operator: ">", value: 10 } as const;
    const repaired = repairFilters([clause], SCHEMA);
    expect(repaired[0]).toBe(clause);
  });

  it("keeps the value of the filter it repairs", () => {
    const repaired = repairFilters(
      [{ kind: "integer", propertyName: "price", operator: ">", value: 10.5 }],
      SCHEMA,
    );
    const clause = repaired[0];
    expect(clause?.kind).toBe("number");
    if (clause?.kind !== "number") return;
    expect(clause.value).toBe(10.5);
  });

  it("does not repair a filter on an array property", () => {
    const clause = { kind: "integer", propertyName: "amount", operator: ">", value: 10 } as const;
    const repaired = repairFilters([clause], { amount: "int[]" });
    expect(repaired[0]?.kind).toBe("integer");
  });
});
