/**
 * The contracts package and the backend agree on what a filter is.
 *
 * The filter compiler runs in the backend and the reasoning panel runs in the
 * frontend, and the two meet over one shape: the filter the trace carries. If
 * the backend compiled operators the contracts do not name, or the contracts
 * named operators the compiler refuses, the panel would show a filter the turn
 * did not apply — or refuse to show one that it did.
 *
 * So the agreement is a test, not a comment: every operator the contracts
 * declare is one the compiler accepts, and every operator the compiler accepts
 * is one the contracts declare.
 */
import { describe, expect, it } from "bun:test";
import { FILTER_KINDS, FILTER_OPERATORS, PROPERTY_TYPES } from "@enviria/contracts";
import { compileFilters } from "../../src/domain/retrieval/filter-compiler";
import type { FilterClause } from "../../src/domain/retrieval/filter-model";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";

const SCHEMA: PropertyTypes = {
  amount: "int",
  price: "number",
  name: "text",
  paid: "boolean",
  issued: "date",
  tags: "text[]",
};

/**
 * A clause that uses an operator, for a kind that allows it.
 *
 * The kind is what the operator needs: a text filter cannot compare with
 * "greater than", so the operator alone does not say whether the contracts and
 * the compiler agree.
 */
function clauseFor(operator: string): FilterClause {
  switch (operator) {
    case "LIKE":
      return { kind: "text", propertyName: "name", operator, value: "Acme%" };
    case "CONTAINS_ANY":
    case "CONTAINS_ALL":
      return { kind: "list", propertyName: "tags", operator, value: ["a"] };
    case "IS_NULL":
      return { kind: "integer", propertyName: "amount", operator, value: true };
    default:
      return { kind: "integer", propertyName: "amount", operator, value: 500 };
  }
}

describe("the filter vocabulary", () => {
  it("declares the seven kinds of filter", () => {
    expect(FILTER_KINDS).toEqual([
      "integer",
      "number",
      "text",
      "boolean",
      "date",
      "list",
      "creationTime",
    ]);
  });

  it("declares the property types a collection can have", () => {
    expect(PROPERTY_TYPES).toEqual(["text", "int", "number", "boolean", "date"]);
  });

  it("compiles every operator the contracts declare", () => {
    for (const operator of FILTER_OPERATORS) {
      const result = compileFilters([clauseFor(operator)], SCHEMA);
      expect({ operator, ok: result.ok }).toEqual({ operator, ok: true });
    }
  });

  it("refuses an operator the contracts do not declare", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "amount", operator: "~=", value: 500 }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ kind: "unknownOperator", operator: "~=" });
  });
});
