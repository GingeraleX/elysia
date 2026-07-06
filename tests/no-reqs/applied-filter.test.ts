/**
 * The filter as the trace carries it.
 *
 * A reader of a saved conversation asks two questions about a turn that
 * filtered: what was asked for, and what it compared. The trace answers both
 * with the same filter in two forms — the text it reads, and the facts it is
 * made of — so a panel can list the clauses without taking the text apart
 * again.
 *
 * The view is of the filter *as it was asked for*: the values are the ones the
 * filter was written with, not the ones the compiler coerced them into. A date
 * written as `2024-01-01` reads as `2024-01-01`, the way the filter that ran
 * was written, and the way upstream shows it.
 *
 * The test reads the view and never re-implements it: a case that re-derived
 * the expected clauses from the input would pass whatever the view did.
 */
import { describe, expect, it } from "bun:test";
import { appliedFilter } from "../../src/domain/retrieval/filter-display";
import type { FilterNode } from "../../src/domain/retrieval/filter-model";

describe("the applied filter", () => {
  it("is nothing when the turn filtered nothing", () => {
    expect(appliedFilter([])).toBeNull();
  });

  it("carries the filter as it reads", () => {
    const filter = appliedFilter([
      { kind: "integer", propertyName: "amount", operator: "=", value: 500 },
    ]);
    expect(filter?.text).toBe("Filter.by_property('amount').equal(500)");
  });

  it("carries one fact per clause", () => {
    const filter = appliedFilter([
      { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
      { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
    ]);
    expect(filter?.clauses).toEqual([
      { operator: ">", property: "amount", value: 500 },
      { operator: "=", property: "name", value: "Acme" },
    ]);
  });

  it("carries the clauses of a bucket, in the order they applied", () => {
    const bucket: FilterNode = {
      kind: "bucket",
      operator: "OR",
      filters: [
        { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
        { kind: "boolean", propertyName: "paid", operator: "=", value: true },
      ],
    };
    const filter = appliedFilter([bucket]);
    expect(filter?.clauses).toEqual([
      { operator: "=", property: "name", value: "Acme" },
      { operator: "=", property: "paid", value: true },
    ]);
  });

  it("carries the clauses of a bucket nested in a bucket", () => {
    const nested: FilterNode = {
      kind: "bucket",
      operator: "AND",
      filters: [
        { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
        {
          kind: "bucket",
          operator: "OR",
          filters: [{ kind: "text", propertyName: "name", operator: "=", value: "Acme" }],
        },
      ],
    };
    const filter = appliedFilter([nested]);
    expect(filter?.clauses).toEqual([
      { operator: ">", property: "amount", value: 500 },
      { operator: "=", property: "name", value: "Acme" },
    ]);
  });

  it("names no property for the creation time", () => {
    const filter = appliedFilter([{ kind: "creationTime", operator: ">", value: "2024-01-01" }]);
    expect(filter?.clauses).toEqual([{ operator: ">", value: "2024-01-01" }]);
  });

  it("says when the length of a property was compared", () => {
    const filter = appliedFilter([
      { kind: "integer", propertyName: "tags", operator: ">", value: 2, length: true },
    ]);
    expect(filter?.clauses).toEqual([{ operator: ">", property: "tags", length: true, value: 2 }]);
  });

  it("says nothing about a length that was not compared", () => {
    const filter = appliedFilter([
      { kind: "text", propertyName: "name", operator: "=", value: "Acme", length: true },
    ]);
    expect(filter?.clauses).toEqual([{ operator: "=", property: "name", value: "Acme" }]);
  });
});
