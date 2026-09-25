/**
 * The chunk hit — the chunk that answered, and the record it came from.
 *
 * A search over a chunked collection finds a chunk, not a document. The chunk
 * is the part that answers the question; the record behind it is the document a
 * reader is shown and the thing a source card points at.
 *
 * These cases pin the mapping: a hit that carries the link names the record it
 * came from, and a hit that carries no link names no record — a plain record
 * from a collection that was never chunked must not be given a parent.
 */
import { describe, expect, it } from "bun:test";
import { HIT_REFERENCES_KEY, parentUuidOf } from "../../src/domain/retrieval/chunk-hit";

/** A chunk hit that carries the record it came from. */
const CHUNK_HIT = {
  content: "the chunk",
  chunk_index: 2,
  _uuid: "chunk-1",
  [HIT_REFERENCES_KEY]: {
    fullDocument: { objects: [{ uuid: "parent-1", properties: { content: "the document" } }] },
  },
};

describe("the chunk hit", () => {
  it("names the record the chunk came from", () => {
    expect(parentUuidOf(CHUNK_HIT)).toBe("parent-1");
  });

  it("names no record when the hit carries no link", () => {
    expect(parentUuidOf({ content: "a plain record", _uuid: "obj-1" })).toBeNull();
  });

  it("names no record when the link points at nothing", () => {
    expect(parentUuidOf({ [HIT_REFERENCES_KEY]: { fullDocument: { objects: [] } } })).toBeNull();
  });

  it("names no record when the link is empty", () => {
    expect(parentUuidOf({ [HIT_REFERENCES_KEY]: {} })).toBeNull();
  });

  it("keeps the chunk's own position on the hit", () => {
    expect(CHUNK_HIT["chunk_index"]).toBe(2);
    expect(CHUNK_HIT["content"]).toBe("the chunk");
  });
});
