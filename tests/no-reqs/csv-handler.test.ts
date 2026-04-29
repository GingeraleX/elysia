/**
 * CsvHandler, as a characterisation test over `csv-parse`.
 *
 * The handler is the only consumer of `csv-parse/sync`, so this file is what
 * makes a major bump of that dependency provable rather than merely
 * type-clean: it pins the parse options the handler passes
 * (`columns: true`, `skip_empty_lines: true`), how a header becomes the record
 * keys, how quoting is honoured, and that a malformed file surfaces as the
 * handler's own error instead of a raw library exception.
 */
import { describe, expect, it } from "bun:test";
import { CsvHandler } from "../../src/application/embeddings/handlers/csv-handler";

function csvFile(text: string): File {
  return new File([text], "rows.csv", { type: "text/csv" });
}

describe("CsvHandler", () => {
  describe("supports", () => {
    it("accepts text/csv only", () => {
      const handler = new CsvHandler();

      expect(handler.supports("text/csv")).toBe(true);
      expect(handler.supports("text/plain")).toBe(false);
    });
  });

  describe("extractChunks", () => {
    it("keys every row by the header and reports csv as the source type", async () => {
      const handler = new CsvHandler();

      const chunks = await handler.extractChunks(csvFile("name,qty\nwidget,3\n"));

      expect(handler.sourceType()).toBe("csv");
      expect(chunks).toEqual([
        {
          content: JSON.stringify({ name: "widget", qty: "3" }),
          index: 0,
          metadata: { type: "csv_row" },
        },
      ]);
    });

    it("skips blank lines between records", async () => {
      const handler = new CsvHandler();

      const chunks = await handler.extractChunks(csvFile("name,qty\nwidget,3\n\nbolt,12\n\n"));

      expect(chunks.map((c) => JSON.parse(c.content))).toEqual([
        { name: "widget", qty: "3" },
        { name: "bolt", qty: "12" },
      ]);
    });

    it("honours quoted fields that contain the delimiter", async () => {
      const handler = new CsvHandler();

      const chunks = await handler.extractChunks(csvFile('name,note\nwidget,"held, pending"\n'));

      expect(JSON.parse(chunks[0]?.content ?? "{}")).toEqual({
        name: "widget",
        note: "held, pending",
      });
    });

    it("returns no chunks for a header-only file", async () => {
      const handler = new CsvHandler();

      expect(await handler.extractChunks(csvFile("name,qty\n"))).toEqual([]);
    });

    it("wraps a malformed file in the handler's own error", async () => {
      const handler = new CsvHandler();

      const attempt = handler.extractChunks(csvFile('name,qty\n"unclosed,3\n'));

      await expect(attempt).rejects.toThrow(/^Failed to parse CSV: /);
    });
  });
});
