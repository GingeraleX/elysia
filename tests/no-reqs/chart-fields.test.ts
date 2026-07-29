/**
 * chart-fields.test.ts — which fields a chart of a set of records is drawn from.
 *
 * A chart is two fields: the one that names each bar and the one that gives it
 * its height. Picking them by accident is how a reader gets a chart of row ids
 * by row names — technically a chart, and a picture of nothing.
 *
 * So the fields are read the way a reader would name them: the measure first
 * ("the amount"), then the thing it belongs to ("the quote's name"), with the
 * bookkeeping fields and the relations' ids left out of the picture entirely.
 */
import { describe, expect, it } from "bun:test";
import { chartFieldsOf } from "../../src/domain/display/chart-fields";

describe("the fields a chart is drawn from", () => {
  it("names the bar by the record and heights it by the measure", () => {
    const fields = chartFieldsOf([
      { name: "PREV-2024-001", amount_total: 1500 },
      { name: "PREV-2024-002", amount_total: 800 },
    ]);

    expect(fields).toEqual({ labelKey: "name", valueKey: "amount_total" });
  });

  it("never measures the row's own id", () => {
    const fields = chartFieldsOf([{ id: 7, name: "PREV-2024-001", amount_total: 1500 }]);

    expect(fields?.valueKey).toBe("amount_total");
  });

  it("never measures a relation's id", () => {
    // A partner id is a number, and charting it measures the database's
    // numbering rather than anything the reader asked about.
    const fields = chartFieldsOf([{ partner_id: 3, name: "PREV-2024-001", amount_total: 1500 }]);

    expect(fields?.valueKey).toBe("amount_total");
  });

  it("prefers the measure a reader would name over any other number", () => {
    const fields = chartFieldsOf([{ id: 1, rank: 4, name: "Acme", probability: 90 }]);

    expect(fields?.valueKey).toBe("probability");
  });

  it("counts the rows per kind when the records carry no measure", () => {
    const fields = chartFieldsOf([
      { name: "PREV-2024-001", state: "draft" },
      { name: "PREV-2024-002", state: "sale" },
    ]);

    expect(fields).toEqual({ labelKey: "state", valueKey: null });
  });

  it("refuses to count by the field that names the row", () => {
    // Counting by name draws one bar of one for every row: a picture of
    // nothing, which is worse than no picture at all.
    expect(chartFieldsOf([{ name: "PREV-2024-001" }])).toBeNull();
  });

  it("leaves the bookkeeping fields out of the picture", () => {
    const fields = chartFieldsOf([
      {
        create_uid: [4, "admin"],
        create_date: "2024-01-01",
        write_date: "2024-02-01",
        display_name: "PREV-2024-001",
        name: "PREV-2024-001",
        amount_total: 1500,
      },
    ]);

    expect(fields).toEqual({ labelKey: "name", valueKey: "amount_total" });
  });

  it("has no fields to draw from when the records carry none", () => {
    expect(chartFieldsOf([])).toBeNull();
    expect(chartFieldsOf([{ content: "a long text" }])).toBeNull();
  });
});
