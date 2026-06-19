/**
 * The pure half of the extract stage: model text → records.
 *
 * These run against string literals only. The engine used to be the only entry
 * point, so reaching these helpers meant importing the module that also builds
 * model clients; now the module under test has no transport at all.
 */
import { describe, expect, it } from "bun:test";
import { parseExtractionJson, stripThinkingBlocks } from "../../src/domain/ingestion/parsing";
import { defined } from "../support/narrow";

describe("stripThinkingBlocks", () => {
  it("removes a closed thinking block and keeps the JSON", () => {
    const body = '<think>the user wants a table</think>\n[{"content":"a"}]';
    expect(stripThinkingBlocks(body)).toBe('[{"content":"a"}]');
  });

  it("drops everything from an unclosed tag so a truncated reply still parses", () => {
    const body = '[{"content":"a"}]\n<think>then I should also';
    expect(stripThinkingBlocks(body)).toBe('[{"content":"a"}]');
  });

  it("leaves clean output untouched", () => {
    expect(stripThinkingBlocks("  []  ")).toBe("[]");
  });
});

describe("parseExtractionJson", () => {
  it("parses the array the prompt asks for", () => {
    const records = parseExtractionJson('[{"content":"a","category":"Staff Profile"}]');
    expect(records).toHaveLength(1);
    expect(defined(records[0]).content).toBe("a");
    expect(defined(records[0]).category).toBe("Staff Profile");
  });

  it("unwraps a records envelope", () => {
    const records = parseExtractionJson('{"records":[{"content":"a"},{"content":"b"}]}');
    expect(records.map((r) => r.content)).toEqual(["a", "b"]);
  });

  it("salvages every complete object when the array is cut off", () => {
    const records = parseExtractionJson('[{"content":"a"},{"content":"b"},{"content":"c"');
    expect(records.map((r) => r.content)).toEqual(["a", "b"]);
  });

  it("tolerates code fences, trailing commas and newlines inside strings", () => {
    const records = parseExtractionJson(
      '```json\n[{"content":"line one\nline two","keywords":["x"],},]\n```',
    );
    expect(records).toHaveLength(1);
    expect(defined(records[0]).content).toBe("line one\nline two");
  });

  it("normalises Italian money and defaults a missing category", () => {
    const [record] = parseExtractionJson(
      '[{"content":"a","primary_value":"€ 1.254.780,50","chart_values":["3","x"]}]',
    );
    expect(defined(record).primary_value).toBe(1254780.5);
    expect(defined(record).chart_values).toEqual([3, 0]);
    expect(defined(record).category).toBe("Operational Procedure");
  });

  it("returns nothing when the reply contains no object", () => {
    expect(parseExtractionJson("I could not read this page.")).toEqual([]);
    expect(parseExtractionJson("")).toEqual([]);
  });
});
