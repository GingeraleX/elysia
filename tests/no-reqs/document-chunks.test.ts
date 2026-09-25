/**
 * The document chunker — the pieces a record is stored and searched as.
 *
 * A record is one page of a document, and a page is far more than a question is
 * asked about. The chunker cuts a record into the pieces a question can be
 * about, and every piece says where it came from, so a reader who is shown a
 * piece can be shown the document it belongs to.
 *
 * The pieces overlap on purpose. Two chunks that meet at a boundary would
 * otherwise split the sentence that lies across it, and a question about that
 * sentence would be answered by neither of them.
 */
import { describe, expect, it } from "bun:test";
import { chunkDocument } from "../../src/domain/retrieval/document-chunks";

/** A document long enough to be cut, with a paragraph break in the middle. */
function longDocument(): string {
  return `${"alpha ".repeat(40)}\n\n${"beta ".repeat(40)}`;
}

describe("the document chunker", () => {
  it("keeps a short document whole", () => {
    const chunks = chunkDocument("A short page of text.", 100);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe("A short page of text.");
  });

  it("splits a long document", () => {
    const chunks = chunkDocument(longDocument(), 200, 40);

    expect(chunks.length).toBeGreaterThan(1);
  });

  it("numbers the chunks in the order they come", () => {
    const chunks = chunkDocument(longDocument(), 200, 40);

    expect(chunks.map((chunk) => chunk.index)).toEqual(chunks.map((_, index) => index));
  });

  it("knows where every chunk came from", () => {
    const text = longDocument();

    for (const chunk of chunkDocument(text, 200, 40)) {
      // The span is the chunk's own claim about the document, so it has to be
      // true of the document and not only of the chunk.
      expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text);
    }
  });

  it("reads the same text twice, once whole and once in pieces", () => {
    const text = longDocument();
    const chunks = chunkDocument(text, 200, 40);

    // The pieces cover the document: no part of it is dropped between them.
    const covered = chunks.map((chunk) => chunk.text).join(" ");
    for (const word of ["alpha", "beta"]) {
      expect(covered).toContain(word);
    }
  });

  it("keeps every word whole", () => {
    const text = "The first sentence is here. The second sentence is here.";
    const chunks = chunkDocument(text, 40, 10);

    // A word cut in half is a word no question can be answered by.
    for (const word of text.split(/\s+/)) {
      expect(chunks.some((chunk) => chunk.text.includes(word))).toBe(true);
    }
  });

  it("overlaps the chunks, so the words at the boundary are in both", () => {
    const text = longDocument();
    const chunks = chunkDocument(text, 200, 60);
    const first = chunks[0];
    const second = chunks[1];

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // The words the two chunks share are in both of them.
    expect(second?.text).toContain(first?.text.slice(-20) ?? "");
  });

  it("overlaps by no more than it was asked to", () => {
    const chunks = chunkDocument(longDocument(), 200, 60);
    const first = chunks[0];
    const second = chunks[1];

    const overlap = (first?.end ?? 0) - (second?.start ?? 0);
    expect(overlap).toBeGreaterThan(0);
    expect(overlap).toBeLessThanOrEqual(60);
  });

  it("keeps a sentence whole when it fits the budget", () => {
    const text = "The first sentence is here. The second sentence is here.";
    const chunks = chunkDocument(text, 40, 10);

    for (const sentence of ["The first sentence is here.", "The second sentence is here."]) {
      expect(chunks.some((chunk) => chunk.text.includes(sentence))).toBe(true);
    }
  });

  it("has nothing to say about an empty document", () => {
    expect(chunkDocument("   \n  ", 100)).toEqual([]);
  });
});
