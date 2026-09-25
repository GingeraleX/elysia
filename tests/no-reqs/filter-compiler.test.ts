/**
 * The filter compiler — the table that says what every kind of filter becomes.
 *
 * The table is the port of upstream's `_build_single_filter` (658),
 * `_build_filter_bucket` (739) and `_build_filters` (770), and it is written
 * as one case per (kind × operator) combination because that is the shape of
 * the thing being ported: upstream declares the legal operators per filter
 * kind in a Pydantic `Literal`, so a combination that upstream cannot express
 * must be refused here too.
 *
 * Every case reads two things out of the compiler: the filter it produced, and
 * the text upstream's `_build_filter_string` (1175) produces for the same
 * input. The text is the part a reader sees, so it is pinned to the byte.
 *
 * The test never re-implements the compiler: it hands the compiler an input
 * and reads its output. A case that re-derived the expected value from the
 * input would pass whatever the compiler did.
 */
import { describe, expect, it } from "bun:test";
import { compileFilters, compileSort } from "../../src/domain/retrieval/filter-compiler";
import type { CompiledFilter } from "../../src/domain/retrieval/filter-compiler";
import { countClauses, describeFilter } from "../../src/domain/retrieval/filter-display";
import type {
  FilterClause,
  FilterNode,
  PropertyTypes,
} from "../../src/domain/retrieval/filter-model";

/** The property types the table compiles against. */
const SCHEMA: PropertyTypes = {
  amount: "int",
  price: "number",
  name: "text",
  paid: "boolean",
  issued: "date",
  tags: "text[]",
  quantities: "int[]",
};

/** The instant a date filter in the table compares against. */
const NEW_YEAR = new Date("2024-01-01T00:00:00.000Z");

/**
 * One row per clause of a compiled filter: what it compares, against what,
 * with what.
 *
 * A projection, not a second implementation: it flattens the tree the
 * compiler produced so a case can state its expectation in one line.
 */
function rows(filter: CompiledFilter | null): Array<[string, string, unknown]> {
  if (!filter) return [];
  if (filter.kind === "and" || filter.kind === "or") return filter.filters.flatMap(rows);
  const target = filter.target.kind === "property" ? filter.target.name : "creationTime";
  return [[filter.operator, target, filter.value]];
}

/** One case of the table: an input, the clause it must become, and its text. */
interface FilterCase {
  readonly name: string;
  readonly clause: FilterClause;
  readonly operator: string;
  readonly target: string;
  readonly value: unknown;
  readonly text: string;
}

const CASES: readonly FilterCase[] = [
  // ── An integer property ──────────────────────────────────────────────
  {
    name: "an integer equality",
    clause: { kind: "integer", propertyName: "amount", operator: "=", value: 500 },
    operator: "equal",
    target: "amount",
    value: 500,
    text: "Filter.by_property('amount').equal(500)",
  },
  {
    name: "an integer inequality",
    clause: { kind: "integer", propertyName: "amount", operator: "!=", value: 500 },
    operator: "notEqual",
    target: "amount",
    value: 500,
    text: "Filter.by_property('amount').not_equal(500)",
  },
  {
    name: "an integer less than",
    clause: { kind: "integer", propertyName: "amount", operator: "<", value: 500 },
    operator: "lessThan",
    target: "amount",
    value: 500,
    text: "Filter.by_property('amount').less_than(500)",
  },
  {
    name: "an integer greater than",
    clause: { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
    operator: "greaterThan",
    target: "amount",
    value: 500,
    text: "Filter.by_property('amount').greater_than(500)",
  },
  {
    name: "an integer less than or equal",
    clause: { kind: "integer", propertyName: "amount", operator: "<=", value: 500 },
    operator: "lessOrEqual",
    target: "amount",
    value: 500,
    text: "Filter.by_property('amount').less_or_equal(500)",
  },
  {
    name: "an integer greater than or equal",
    clause: { kind: "integer", propertyName: "amount", operator: ">=", value: 500 },
    operator: "greaterOrEqual",
    target: "amount",
    value: 500,
    text: "Filter.by_property('amount').greater_or_equal(500)",
  },
  {
    name: "an integer that is null",
    clause: { kind: "integer", propertyName: "amount", operator: "IS_NULL", value: true },
    operator: "isNull",
    target: "amount",
    value: true,
    text: "Filter.by_property('amount').is_none(True)",
  },
  // ── A number property ────────────────────────────────────────────────
  {
    name: "a number equality",
    clause: { kind: "number", propertyName: "price", operator: "=", value: 19.99 },
    operator: "equal",
    target: "price",
    value: 19.99,
    text: "Filter.by_property('price').equal(19.99)",
  },
  {
    name: "a number inequality",
    clause: { kind: "number", propertyName: "price", operator: "!=", value: 19.99 },
    operator: "notEqual",
    target: "price",
    value: 19.99,
    text: "Filter.by_property('price').not_equal(19.99)",
  },
  {
    name: "a number less than",
    clause: { kind: "number", propertyName: "price", operator: "<", value: 19.99 },
    operator: "lessThan",
    target: "price",
    value: 19.99,
    text: "Filter.by_property('price').less_than(19.99)",
  },
  {
    name: "a number greater than",
    clause: { kind: "number", propertyName: "price", operator: ">", value: 19.99 },
    operator: "greaterThan",
    target: "price",
    value: 19.99,
    text: "Filter.by_property('price').greater_than(19.99)",
  },
  {
    name: "a number less than or equal",
    clause: { kind: "number", propertyName: "price", operator: "<=", value: 19.99 },
    operator: "lessOrEqual",
    target: "price",
    value: 19.99,
    text: "Filter.by_property('price').less_or_equal(19.99)",
  },
  {
    name: "a number greater than or equal",
    clause: { kind: "number", propertyName: "price", operator: ">=", value: 19.99 },
    operator: "greaterOrEqual",
    target: "price",
    value: 19.99,
    text: "Filter.by_property('price').greater_or_equal(19.99)",
  },
  {
    name: "a number that is null",
    clause: { kind: "number", propertyName: "price", operator: "IS_NULL", value: false },
    operator: "isNull",
    target: "price",
    value: false,
    text: "Filter.by_property('price').is_none(False)",
  },
  // ── A text property ──────────────────────────────────────────────────
  {
    name: "a text equality",
    clause: { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
    operator: "equal",
    target: "name",
    value: "Acme",
    text: "Filter.by_property('name').equal('Acme')",
  },
  {
    name: "a text inequality",
    clause: { kind: "text", propertyName: "name", operator: "!=", value: "Acme" },
    operator: "notEqual",
    target: "name",
    value: "Acme",
    text: "Filter.by_property('name').not_equal('Acme')",
  },
  {
    name: "a text match",
    clause: { kind: "text", propertyName: "name", operator: "LIKE", value: "Acme%" },
    operator: "like",
    target: "name",
    value: "Acme%",
    text: "Filter.by_property('name').like('Acme%')",
  },
  {
    name: "a text that is null",
    clause: { kind: "text", propertyName: "name", operator: "IS_NULL", value: true },
    operator: "isNull",
    target: "name",
    value: true,
    text: "Filter.by_property('name').is_none(True)",
  },
  // ── A boolean property ───────────────────────────────────────────────
  {
    name: "a boolean equality",
    clause: { kind: "boolean", propertyName: "paid", operator: "=", value: true },
    operator: "equal",
    target: "paid",
    value: true,
    text: "Filter.by_property('paid').equal(True)",
  },
  {
    name: "a boolean inequality",
    clause: { kind: "boolean", propertyName: "paid", operator: "!=", value: false },
    operator: "notEqual",
    target: "paid",
    value: false,
    text: "Filter.by_property('paid').not_equal(False)",
  },
  {
    name: "a boolean that is null",
    clause: { kind: "boolean", propertyName: "paid", operator: "IS_NULL", value: true },
    operator: "isNull",
    target: "paid",
    value: true,
    text: "Filter.by_property('paid').is_none(True)",
  },
  // ── A date property ──────────────────────────────────────────────────
  {
    name: "a date equality",
    clause: { kind: "date", propertyName: "issued", operator: "=", value: "2024-01-01" },
    operator: "equal",
    target: "issued",
    value: NEW_YEAR,
    text: "Filter.by_property('issued').equal('2024-01-01')",
  },
  {
    name: "a date inequality",
    clause: { kind: "date", propertyName: "issued", operator: "!=", value: "2024-01-01" },
    operator: "notEqual",
    target: "issued",
    value: NEW_YEAR,
    text: "Filter.by_property('issued').not_equal('2024-01-01')",
  },
  {
    name: "a date before",
    clause: { kind: "date", propertyName: "issued", operator: "<", value: "2024-01-01" },
    operator: "lessThan",
    target: "issued",
    value: NEW_YEAR,
    text: "Filter.by_property('issued').less_than('2024-01-01')",
  },
  {
    name: "a date after",
    clause: { kind: "date", propertyName: "issued", operator: ">", value: "2024-01-01" },
    operator: "greaterThan",
    target: "issued",
    value: NEW_YEAR,
    text: "Filter.by_property('issued').greater_than('2024-01-01')",
  },
  {
    name: "a date before or on",
    clause: { kind: "date", propertyName: "issued", operator: "<=", value: "2024-01-01" },
    operator: "lessOrEqual",
    target: "issued",
    value: NEW_YEAR,
    text: "Filter.by_property('issued').less_or_equal('2024-01-01')",
  },
  {
    name: "a date after or on",
    clause: { kind: "date", propertyName: "issued", operator: ">=", value: "2024-01-01" },
    operator: "greaterOrEqual",
    target: "issued",
    value: NEW_YEAR,
    text: "Filter.by_property('issued').greater_or_equal('2024-01-01')",
  },
  {
    name: "a date that is null",
    clause: { kind: "date", propertyName: "issued", operator: "IS_NULL", value: true },
    operator: "isNull",
    target: "issued",
    value: true,
    text: "Filter.by_property('issued').is_none(True)",
  },
  // ── A list property ──────────────────────────────────────────────────
  {
    name: "a list equality",
    clause: { kind: "list", propertyName: "tags", operator: "=", value: ["a", "b"] },
    operator: "equal",
    target: "tags",
    value: ["a", "b"],
    text: "Filter.by_property('tags').equal(['a', 'b'])",
  },
  {
    name: "a list inequality",
    clause: { kind: "list", propertyName: "tags", operator: "!=", value: ["a", "b"] },
    operator: "notEqual",
    target: "tags",
    value: ["a", "b"],
    text: "Filter.by_property('tags').not_equal(['a', 'b'])",
  },
  {
    name: "a list that contains any of",
    clause: { kind: "list", propertyName: "tags", operator: "CONTAINS_ANY", value: ["a", "b"] },
    operator: "containsAny",
    target: "tags",
    value: ["a", "b"],
    text: "Filter.by_property('tags').contains_any(['a', 'b'])",
  },
  {
    name: "a list that contains all of",
    clause: { kind: "list", propertyName: "tags", operator: "CONTAINS_ALL", value: ["a", "b"] },
    operator: "containsAll",
    target: "tags",
    value: ["a", "b"],
    text: "Filter.by_property('tags').contains_all(['a', 'b'])",
  },
  {
    name: "a list that is null",
    clause: { kind: "list", propertyName: "tags", operator: "IS_NULL", value: true },
    operator: "isNull",
    target: "tags",
    value: true,
    text: "Filter.by_property('tags').is_none(True)",
  },
  // ── The creation time ────────────────────────────────────────────────
  {
    name: "a creation time equality",
    clause: { kind: "creationTime", operator: "=", value: "2024-01-01" },
    operator: "equal",
    target: "creationTime",
    value: NEW_YEAR,
    text: "Filter.by_creation_time().equal('2024-01-01')",
  },
  {
    name: "a creation time before",
    clause: { kind: "creationTime", operator: "<", value: "2024-01-01" },
    operator: "lessThan",
    target: "creationTime",
    value: NEW_YEAR,
    text: "Filter.by_creation_time().less_than('2024-01-01')",
  },
  {
    name: "a creation time after",
    clause: { kind: "creationTime", operator: ">", value: "2024-01-01" },
    operator: "greaterThan",
    target: "creationTime",
    value: NEW_YEAR,
    text: "Filter.by_creation_time().greater_than('2024-01-01')",
  },
  {
    name: "a creation time before or on",
    clause: { kind: "creationTime", operator: "<=", value: "2024-01-01" },
    operator: "lessOrEqual",
    target: "creationTime",
    value: NEW_YEAR,
    text: "Filter.by_creation_time().less_or_equal('2024-01-01')",
  },
  {
    name: "a creation time after or on",
    clause: { kind: "creationTime", operator: ">=", value: "2024-01-01" },
    operator: "greaterOrEqual",
    target: "creationTime",
    value: NEW_YEAR,
    text: "Filter.by_creation_time().greater_or_equal('2024-01-01')",
  },
];

describe("the filter compiler", () => {
  for (const testCase of CASES) {
    it(`compiles ${testCase.name}`, () => {
      const result = compileFilters([testCase.clause], SCHEMA);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(rows(result.filter)).toEqual([[testCase.operator, testCase.target, testCase.value]]);
      expect(describeFilter(result.clauses)).toBe(testCase.text);
    });
  }

  it("compiles no filters into no filter at all", () => {
    const result = compileFilters([], SCHEMA);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter).toBeNull();
    expect(describeFilter(result.clauses)).toBeNull();
  });

  it("keeps the length of a filter on an array property", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "quantities", operator: ">", value: 3, length: true }],
      SCHEMA,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter).toEqual({
      kind: "clause",
      operator: "greaterThan",
      target: { kind: "property", name: "quantities", length: true },
      value: 3,
    });
  });

  it("drops the length of a filter on a property that cannot have one", () => {
    const result = compileFilters(
      [{ kind: "text", propertyName: "name", operator: "=", value: "Acme", length: true }],
      SCHEMA,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter).toEqual({
      kind: "clause",
      operator: "equal",
      target: { kind: "property", name: "name", length: false },
      value: "Acme",
    });
  });

  it("truncates a float value on an integer property", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "amount", operator: ">", value: 500.7 }],
      SCHEMA,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(rows(result.filter)).toEqual([["greaterThan", "amount", 500]]);
  });

  it("ANDs the clauses of a bucket", () => {
    const bucket: FilterNode = {
      kind: "bucket",
      operator: "AND",
      filters: [
        { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
        { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
      ],
    };
    const result = compileFilters([bucket], SCHEMA);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter).toEqual({
      kind: "and",
      filters: [
        {
          kind: "clause",
          operator: "greaterThan",
          target: { kind: "property", name: "amount", length: false },
          value: 500,
        },
        {
          kind: "clause",
          operator: "equal",
          target: { kind: "property", name: "name", length: false },
          value: "Acme",
        },
      ],
    });
    expect(describeFilter(result.clauses)).toBe(
      "Filter.all_of([\n    Filter.by_property('amount').greater_than(500),\n    Filter.by_property('name').equal('Acme')\n])",
    );
  });

  it("ORs the clauses of a bucket", () => {
    const bucket: FilterNode = {
      kind: "bucket",
      operator: "OR",
      filters: [
        { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
        { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
      ],
    };
    const result = compileFilters([bucket], SCHEMA);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter?.kind).toBe("or");
    expect(describeFilter(result.clauses)).toBe(
      "Filter.any_of([\n    Filter.by_property('amount').greater_than(500),\n    Filter.by_property('name').equal('Acme')\n])",
    );
  });

  it("compiles a bucket nested in a bucket", () => {
    const nested: FilterNode = {
      kind: "bucket",
      operator: "AND",
      filters: [
        { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
        {
          kind: "bucket",
          operator: "OR",
          filters: [
            { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
            { kind: "boolean", propertyName: "paid", operator: "=", value: true },
          ],
        },
      ],
    };
    const result = compileFilters([nested], SCHEMA);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter?.kind).toBe("and");
    // Upstream joins a nested bucket verbatim — `_build_filter_bucket_string`
    // (1147) splices the inner string in as it stands, so the inner filters sit
    // at the outer indent rather than being re-indented. The odd shape is
    // upstream's, and the text here is the same text.
    expect(describeFilter(result.clauses)).toBe(
      "Filter.all_of([\n    Filter.by_property('amount').greater_than(500),\n    Filter.any_of([\n    Filter.by_property('name').equal('Acme'),\n    Filter.by_property('paid').equal(True)\n])\n])",
    );
  });

  it("ANDs several filters given at the top level", () => {
    const result = compileFilters(
      [
        { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
        { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
      ],
      SCHEMA,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filter?.kind).toBe("and");
    expect(describeFilter(result.clauses)).toBe(
      "Filter.all_of([\n    Filter.by_property('amount').greater_than(500),\n    Filter.by_property('name').equal('Acme')\n])",
    );
  });

  it("counts the clauses of a filter", () => {
    const nodes: readonly FilterNode[] = [
      { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
      {
        kind: "bucket",
        operator: "OR",
        filters: [
          { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
          { kind: "boolean", propertyName: "paid", operator: "=", value: true },
        ],
      },
    ];
    expect(countClauses(nodes)).toBe(3);
  });
});

describe("the filter compiler refuses what it cannot honour", () => {
  it("refuses an unknown operator", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "amount", operator: "~=", value: 500 }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ kind: "unknownOperator", operator: "~=" });
  });

  it("refuses an unknown property", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "missing", operator: "=", value: 500 }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ kind: "unknownProperty", property: "missing" });
  });

  it("refuses a filter whose kind does not fit the property", () => {
    const result = compileFilters(
      [{ kind: "text", propertyName: "amount", operator: "=", value: "Acme" }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "typeMismatch",
      property: "amount",
      expected: "int",
      received: "text",
    });
  });

  it("refuses a value that does not fit the property", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "amount", operator: "=", value: "Acme" }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "typeMismatch",
      property: "amount",
      expected: "int",
      received: "string",
    });
  });

  it("refuses an operator the kind of the filter does not allow", () => {
    const result = compileFilters(
      [{ kind: "integer", propertyName: "amount", operator: "LIKE", value: "Acme" }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "operatorNotAllowed",
      operator: "LIKE",
      clause: "integer",
    });
  });

  it("refuses a date it cannot read", () => {
    const result = compileFilters(
      [{ kind: "date", propertyName: "issued", operator: "=", value: "the day before" }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ kind: "invalidDate", value: "the day before" });
  });

  it("refuses a list whose elements do not fit the property", () => {
    const result = compileFilters(
      [{ kind: "list", propertyName: "tags", operator: "CONTAINS_ANY", value: [1, 2] }],
      SCHEMA,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "typeMismatch",
      property: "tags",
      expected: "text[]",
      received: "number[]",
    });
  });
});

describe("the compiled sort", () => {
  it("sorts a filter-only search", () => {
    expect(compileSort({ propertyName: "amount", direction: "ascending" }, "filterOnly")).toEqual({
      property: "amount",
      ascending: true,
    });
  });

  it("sorts a filter-only search downwards", () => {
    expect(compileSort({ propertyName: "amount", direction: "descending" }, "filterOnly")).toEqual({
      property: "amount",
      ascending: false,
    });
  });

  it("does not sort a search that ranks by relevance", () => {
    expect(compileSort({ propertyName: "amount", direction: "ascending" }, "hybrid")).toBeNull();
    expect(compileSort({ propertyName: "amount", direction: "ascending" }, "keyword")).toBeNull();
    expect(compileSort({ propertyName: "amount", direction: "ascending" }, "vector")).toBeNull();
  });

  it("sorts nothing when no sort was asked for", () => {
    expect(compileSort(undefined, "filterOnly")).toBeNull();
  });
});
