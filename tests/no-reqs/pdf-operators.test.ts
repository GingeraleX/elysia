/**
 * The BT/ET operator scan, as a pure function.
 *
 * This is the last resort for uncompressed PDFs whose operator stream shows text
 * the parser could not follow. It is deliberately dumb: every parenthesised string
 * inside a BT…ET block, in order, decoded for the PDF escapes, blocks joined by a
 * space. The cases below pin that, including what "dumb" means on malformed input:
 * it never throws, it just finds fewer strings.
 */
import { describe, expect, it } from "bun:test";
import { pdfOperatorsToText } from "../../src/application/ingestion/extract/pdf-text";

describe("pdfOperatorsToText", () => {
  it("collects every drawn string in order, operator-heavy input included", () => {
    const raw =
      "q 1 0 0 1 72 712 cm BT /F1 12 Tf 14 TL 72 712 Td (Alpha) Tj (Beta) Tj 0 -14 Td [(Gamma)] TJ ET Q";

    expect(pdfOperatorsToText(raw)).toBe("Alpha Beta Gamma");
  });

  it("joins separate blocks with a space", () => {
    expect(pdfOperatorsToText("BT (one) Tj ET\nBT (two) Tj ET")).toBe("one two");
  });

  it("splits array-form TJ runs into their strings", () => {
    expect(pdfOperatorsToText("BT [(a) (b)] TJ ET")).toBe("a b");
  });

  it("decodes the newline, tab and backslash escapes", () => {
    const raw = String.raw`BT (line1\nline2) Tj (col1\tcol2) Tj (back\\slash) Tj ET`;

    const text = pdfOperatorsToText(raw);

    expect(text).toContain("line1\nline2");
    expect(text).toContain("col1\tcol2");
    expect(text).toContain("back\\slash");
  });

  it("truncates at an escaped close paren — the scan does not know about escapes", () => {
    expect(pdfOperatorsToText(String.raw`BT (Hello \(world\)) Tj ET`)).toBe("Hello (world\\");
  });

  it("is empty for empty input", () => {
    expect(pdfOperatorsToText("")).toBe("");
  });

  it("is empty when there is no BT/ET block", () => {
    expect(pdfOperatorsToText("%PDF-1.4\n(QBD) Tj\nstream endstream")).toBe("");
  });

  it("is empty when a block draws no strings", () => {
    expect(pdfOperatorsToText("BT /F1 12 Tf 72 712 Td ET")).toBe("");
  });

  it("drops whitespace-only strings", () => {
    expect(pdfOperatorsToText("BT (   ) Tj (Real) Tj ET")).toBe("Real");
  });

  it("ignores strings outside a BT/ET block", () => {
    expect(pdfOperatorsToText("(outside) Tj\nBT (inside) Tj ET")).toBe("inside");
  });

  it("never throws on an unterminated block, it just finds nothing", () => {
    expect(pdfOperatorsToText("BT (orphan Tj")).toBe("");
  });

  it("stops at the first close paren of a nested string (malformed input)", () => {
    expect(pdfOperatorsToText("BT (a (b) c) Tj ET")).toBe("a (b");
  });

  it("never throws on binary noise", () => {
    expect(pdfOperatorsToText("\u0000\u0001BT\u0002(\u0003) Tj\u0004ET\u0005")).toBe("");
  });
});
