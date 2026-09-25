import { describe, expect, it } from "bun:test";
import { erpOrderFields } from "../../src/domain/erp/erp-policy";

describe("erpOrderFields", () => {
  it("reads plain and directed order keys", () => {
    expect(erpOrderFields("name")).toEqual(["name"]);
    expect(erpOrderFields("probability desc")).toEqual(["probability"]);
    expect(erpOrderFields("stage_id, probability desc")).toEqual(["stage_id", "probability"]);
  });

  it("accepts the nulls placement Odoo's order clause supports", () => {
    expect(erpOrderFields("probability desc nulls last")).toEqual(["probability"]);
    expect(erpOrderFields("probability desc nulls first")).toEqual(["probability"]);
    expect(erpOrderFields("name asc nulls last, id desc")).toEqual(["name", "id"]);
  });

  it("rejects anything that is not an order clause", () => {
    for (const order of [
      "probability desc nulls middle",
      "probability desc nulls",
      "probability; drop table",
      "",
      "1 desc",
    ]) {
      expect(erpOrderFields(order)).toBeNull();
    }
  });
});
