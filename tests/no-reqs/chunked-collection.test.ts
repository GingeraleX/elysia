/**
 * The chunked collection — the class a collection's chunks live in.
 *
 * Upstream keeps a collection's chunks in a class of their own, named after the
 * collection, and searches that class rather than the whole document. A question
 * about a paragraph in the middle of a long report cannot be answered by a search
 * over the report's first page: the granularity the reader asked for is the
 * granularity the search has to run at.
 *
 * The naming and the resolution live in the domain because three ends need them
 * and none of them owns them — the ingestion writes the chunks, the retrieval
 * finds them, the deletion drops them. A name written twice is a name that will
 * drift, and a drift here is a collection whose chunks are searched under a name
 * nobody can predict.
 */
import { describe, expect, it } from "bun:test";
import {
  chunkedCollectionName,
  isChunkedCollectionName,
  parentCollectionName,
  resolveRetrievalTarget,
} from "../../src/domain/retrieval/chunked-collection";

describe("the chunked collection", () => {
  it("is named after the collection it belongs to", () => {
    expect(chunkedCollectionName("Orders")).toBe("ENVIRIA_CHUNKED_Orders__");
  });

  it("keeps the collection's own name, letter for letter", () => {
    // Two classes that differ only in case are two different classes here, so
    // folding the name to lower case would put one collection's chunks in the
    // other's class.
    expect(chunkedCollectionName("orders")).not.toBe(chunkedCollectionName("Orders"));
  });

  it("is recognised by its name", () => {
    expect(isChunkedCollectionName("ENVIRIA_CHUNKED_Orders__")).toBe(true);
  });

  it("is not what an ordinary collection is called", () => {
    expect(isChunkedCollectionName("Orders")).toBe(false);
  });

  it("names the collection it belongs to", () => {
    expect(parentCollectionName("ENVIRIA_CHUNKED_Orders__")).toBe("Orders");
  });

  it("belongs to no collection when it is not a chunk collection", () => {
    expect(parentCollectionName("Orders")).toBeNull();
  });

  it("is what a chunked collection resolves to", () => {
    expect(resolveRetrievalTarget("Orders", true)).toEqual({
      collection: "ENVIRIA_CHUNKED_Orders__",
      shape: "chunked",
    });
  });

  it("leaves a plain collection as it is", () => {
    expect(resolveRetrievalTarget("Orders", false)).toEqual({
      collection: "Orders",
      shape: "plain",
    });
  });
});
