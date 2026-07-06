/**
 * The prompt that asks a model for the shape of a search.
 *
 * The model cannot filter on a property it does not know exists, so the prompt
 * carries the tenant's current schema — the collections it may search and the
 * properties each of them has. These cases pin that the prompt says what the
 * answer must look like, so the reader of the answer has one shape to read.
 */
import { describe, expect, it } from "bun:test";
import {
  buildQueryShapePrompt,
  type QueryShapePromptInput,
} from "../../src/domain/brain/query-shape-prompt";

const INPUT: QueryShapePromptInput = {
  question: "orders over 500 in the north",
  collections: [
    { name: "Orders", propertyTypes: { primary_value: "number", status: "text" } },
    { name: "Invoices", propertyTypes: { primary_value: "number", paid: "boolean" } },
  ],
};

describe("the shape prompt", () => {
  it("asks for one JSON object with the fields the shape has", () => {
    const { system } = buildQueryShapePrompt(INPUT);

    expect(system).toContain("target_collections");
    expect(system).toContain("search_type");
    expect(system).toContain("search_query");
    expect(system).toContain("sort_by");
    expect(system).toContain("filter_buckets");
    expect(system).toContain("limit");
    expect(system).toContain("JSON");
  });

  it("names the collections the model may choose from", () => {
    const { user } = buildQueryShapePrompt(INPUT);

    expect(user).toContain("Orders");
    expect(user).toContain("Invoices");
    expect(user).toContain("orders over 500 in the north");
  });

  it("carries the property types of each collection, so the model can filter on them", () => {
    const { user } = buildQueryShapePrompt(INPUT);

    expect(user).toContain("primary_value: number");
    expect(user).toContain("status: text");
    expect(user).toContain("paid: boolean");
  });

  it("names the filter kinds and the operators it may use", () => {
    const { system } = buildQueryShapePrompt(INPUT);

    for (const kind of ["integer", "number", "text", "boolean", "date", "list", "creationTime"]) {
      expect(system).toContain(kind);
    }
    for (const operator of ["=", "!=", "<", ">", "<=", ">=", "LIKE", "CONTAINS_ANY", "IS_NULL"]) {
      expect(system).toContain(operator);
    }
  });

  it("asks for at most a hundred records", () => {
    const { system } = buildQueryShapePrompt(INPUT);

    expect(system).toContain("100");
  });
});
