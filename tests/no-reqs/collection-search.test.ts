/**
 * The search modes — how a turn's question reaches the database.
 *
 * Upstream's `_handle_search` (util.py 568) runs one of four searches: the
 * objects themselves for a filter-only question, a hybrid search for words and
 * meaning together, a vector search for the meaning alone, and a keyword search
 * for the words alone. The sort belongs to the filter-only search and to nothing
 * else, because a search that ranks by relevance has an order of its own.
 *
 * These cases drive the search through its port, so the module that talks to
 * Weaviate is exercised without a cluster: the fake client records which
 * search was asked for and what it was given.
 */
import { describe, expect, it } from "bun:test";
import { CollectionSearch } from "../../src/infrastructure/weaviate/collection-search";
import type { WeaviateQueryPort } from "../../src/infrastructure/weaviate/tenant-repository";
import type { CompiledFilter, CompiledSort } from "../../src/domain/retrieval/filter-compiler";
import { propertyFilter, timeFilter, type FakeFilterValue } from "./support/weaviate-filter-double";

/** The searches the client can be asked for. */
type SearchMethod = "hybrid" | "bm25" | "nearVector" | "fetchObjects";

/** One search the client was asked for. */
interface RecordedSearch {
  method: SearchMethod;
  query?: string;
  vector?: number[];
  options: Record<string, unknown>;
}

/** The sort the client carries, as the client holds it. */
interface RecordedSort {
  sorts: { property: string; ascending: boolean }[];
}

const RECORDS = [
  { uuid: "obj-1", properties: { status: "open" }, metadata: { distance: 0.1, score: 0.9 } },
];

/**
 * A chunk and the record it came from.
 *
 * The chunk carries the reference the search brings back: the record behind it,
 * which is what a reader is shown.
 */
const CHUNK_RECORDS = [
  {
    uuid: "chunk-1",
    properties: { content: "the chunk", chunk_index: 0 },
    metadata: { distance: 0.1, score: 0.9 },
    references: {
      fullDocument: {
        objects: [{ uuid: "parent-1", properties: { content: "the whole document" } }],
      },
    },
  },
];

/** A client that records the searches it was asked for. */
function fakePort(
  recorded: RecordedSearch[],
  records: readonly unknown[] = RECORDS,
): WeaviateQueryPort {
  const client = {
    collections: {
      get: (_name: string) => ({
        filter: {
          byProperty: (property: string, length?: boolean) => propertyFilter(property, length),
          byCreationTime: () => timeFilter(),
        },
        query: {
          hybrid: async (query: string, options: Record<string, unknown> = {}) => {
            recorded.push({ method: "hybrid", query, options });
            return { objects: records };
          },
          bm25: async (query: string, options: Record<string, unknown> = {}) => {
            recorded.push({ method: "bm25", query, options });
            return { objects: records };
          },
          nearVector: async (vector: number[], options: Record<string, unknown> = {}) => {
            recorded.push({ method: "nearVector", vector, options });
            return { objects: records };
          },
          fetchObjects: async (options: Record<string, unknown> = {}) => {
            recorded.push({ method: "fetchObjects", options });
            return { objects: records };
          },
        },
      }),
    },
  };
  return {
    v3: async () => client as never,
    retry: async <T>(fn: () => Promise<T>) => fn(),
  };
}

/** The filter of a question about a number. */
const NUMBER_FILTER: CompiledFilter = {
  kind: "clause",
  target: { kind: "property", name: "primary_value", length: false },
  operator: "greaterThan",
  value: 500,
};

/** The order of a filter-only question. */
const SORT: CompiledSort = { property: "primary_value", ascending: false };

describe("the search modes", () => {
  it("asks the collection for a hybrid search when the words and the meaning count", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "hybrid",
      query: "big orders",
      queryVector: [0.1, 0.2],
      limit: 20,
    });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.method).toBe("hybrid");
    expect(recorded[0]?.query).toBe("big orders");
    expect(recorded[0]?.options["vector"]).toEqual([0.1, 0.2]);
    expect(recorded[0]?.options["limit"]).toBe(20);
  });

  it("asks the collection for a keyword search when only the words count", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "keyword",
      query: "big orders",
      limit: 20,
    });

    expect(recorded[0]?.method).toBe("bm25");
    expect(recorded[0]?.query).toBe("big orders");
  });

  it("asks the collection for a vector search when only the meaning counts", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "vector",
      query: "big orders",
      queryVector: [0.1, 0.2],
      limit: 20,
    });

    expect(recorded[0]?.method).toBe("nearVector");
    expect(recorded[0]?.vector).toEqual([0.1, 0.2]);
  });

  it("asks the collection for the objects themselves when the filters are the question", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "filterOnly",
      query: "",
      limit: 20,
    });

    expect(recorded[0]?.method).toBe("fetchObjects");
    expect(recorded[0]?.query).toBeUndefined();
  });

  it("carries the order into a filter-only search", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "filterOnly",
      query: "",
      limit: 20,
      sort: SORT,
    });

    const sort = recorded[0]?.options["sort"] as RecordedSort | undefined;
    expect(sort?.sorts[0]?.property).toBe("primary_value");
    expect(sort?.sorts[0]?.ascending).toBe(false);
  });

  it("does not carry the order into a search that ranks by relevance", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "hybrid",
      query: "big orders",
      queryVector: [0.1, 0.2],
      limit: 20,
      sort: SORT,
    });

    expect(recorded[0]?.options["sort"]).toBeUndefined();
  });

  it("carries the filter it was given", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "filterOnly",
      query: "",
      limit: 20,
      filter: NUMBER_FILTER,
    });

    const filter = recorded[0]?.options["filters"] as FakeFilterValue | undefined;
    expect(filter?.operator).toBe("GreaterThan");
    expect(filter?.target?.property).toBe("primary_value");
    expect(filter?.value).toBe(500);
  });

  it("asks for no filter when the question named none", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "hybrid",
      query: "big orders",
      queryVector: [0.1, 0.2],
      limit: 20,
    });

    expect(recorded[0]?.options["filters"]).toBeUndefined();
  });

  it("brings the records back with their uuid and their score", async () => {
    const recorded: RecordedSearch[] = [];
    const { items } = await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "hybrid",
      query: "big orders",
      queryVector: [0.1, 0.2],
      limit: 20,
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: "open", _uuid: "obj-1", _distance: 0.1, _score: 0.9 });
  });

  it("asks for the references it was told to bring back", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "ENVIRIA_CHUNKED_Orders__",
      mode: "keyword",
      query: "big orders",
      limit: 20,
      returnReferences: ["fullDocument"],
    });

    expect(recorded[0]?.options["returnReferences"]).toEqual([{ linkOn: "fullDocument" }]);
  });

  it("brings the references back with the record", async () => {
    const recorded: RecordedSearch[] = [];
    const { items } = await new CollectionSearch(fakePort(recorded, CHUNK_RECORDS)).search({
      collection_name: "ENVIRIA_CHUNKED_Orders__",
      mode: "keyword",
      query: "big orders",
      limit: 20,
      returnReferences: ["fullDocument"],
    });

    expect(items[0]).toMatchObject({
      _references: { fullDocument: { objects: [{ uuid: "parent-1" }] } },
    });
  });

  it("asks for no references when the question named none", async () => {
    const recorded: RecordedSearch[] = [];
    await new CollectionSearch(fakePort(recorded)).search({
      collection_name: "Orders",
      mode: "hybrid",
      query: "big orders",
      queryVector: [0.1, 0.2],
      limit: 20,
    });

    expect(recorded[0]?.options["returnReferences"]).toBeUndefined();
  });
});
