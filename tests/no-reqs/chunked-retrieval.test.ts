/**
 * The chunked retrieval — a chunked collection is searched through its chunks,
 * and a hit is shown with the record it came from.
 *
 * Upstream's answer to the same question (`DocumentRetrieval._get_related_documents`,
 * objects.py 227): the search runs over the chunks, the chunks are mapped back to
 * the documents they were cut from, and the frontend is given the documents while
 * the model is given the chunks. Two audiences, two shapes — and the link between
 * them is the `fullDocument` reference the chunk carries.
 *
 * These cases pin the three things that make that work: the collection resolves
 * to its chunk class, the search asks for the link back, and the card the reader
 * is shown points at the record rather than at the piece of it.
 */
import { describe, expect, it } from "bun:test";
import { queryTool } from "../../src/application/chat/pipeline/tools/query";
import { resolveCollectionTargets } from "../../src/application/chat/pipeline/tools/collection-target";
import { parentDocumentsOf } from "../../src/domain/retrieval/parent-documents";
import { chunkedCollectionName } from "../../src/domain/retrieval/chunked-collection";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";
import type { CollectionSearchRequest } from "../../src/infrastructure/weaviate/collection-search";
import { getMessages } from "../../src/domain/locales";
import { makeService } from "./support/chat-turn-harness";

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

const SCHEMA: Record<string, PropertyTypes> = {
  Orders: { primary_value: "number", status: "text" },
};

/** A chunk that answered, and the record it was cut from. */
const CHUNK_HIT = {
  content: "the chunk text",
  title: "The Parent",
  chunk_index: 0,
  chunk_spans: [10, 20],
  _uuid: "chunk-1",
  _references: {
    fullDocument: {
      objects: [
        {
          uuid: "parent-1",
          properties: { content: "the whole document", title: "The Parent" },
        },
      ],
    },
  },
};

/** A record of a collection that was never chunked. */
const PLAIN_HIT = {
  content: "the whole document",
  title: "The Parent",
  _uuid: "plain-1",
};

describe("the collection a turn searches", () => {
  it("a chunked collection resolves to its chunk collection", async () => {
    const targets = await resolveCollectionTargets(
      { isChunkedCollection: async (name) => name === "Orders" },
      ["Orders", "Invoices"],
    );

    expect(targets).toEqual([
      { collection: "Orders", target: chunkedCollectionName("Orders"), shape: "chunked" },
      { collection: "Invoices", target: "Invoices", shape: "plain" },
    ]);
  });

  it("a plain collection is unaffected", async () => {
    const targets = await resolveCollectionTargets({ isChunkedCollection: async () => false }, [
      "Orders",
    ]);

    expect(targets).toEqual([{ collection: "Orders", target: "Orders", shape: "plain" }]);
  });

  it("a collection that cannot be checked is searched as it is", async () => {
    // The check is a question asked of the database, and a database that cannot
    // be asked must not end the turn: the collection is searched as it is.
    const targets = await resolveCollectionTargets(
      {
        isChunkedCollection: async () => {
          throw new Error("the database is unreachable");
        },
      },
      ["Orders"],
    );

    expect(targets).toEqual([{ collection: "Orders", target: "Orders", shape: "plain" }]);
  });
});

describe("a hit that came from a chunk", () => {
  it("maps back to the record it came from", () => {
    const [parent] = parentDocumentsOf([CHUNK_HIT]);

    expect(parent).toMatchObject({
      _uuid: "parent-1",
      content: "the whole document",
      title: "The Parent",
    });
  });

  it("carries the span of the chunk that answered", () => {
    const [parent] = parentDocumentsOf([CHUNK_HIT]);

    expect(parent?.["chunk_spans"]).toEqual([{ start: 10, end: 20, uuid: "chunk-1" }]);
  });

  it("keeps one entry per record, with every chunk that answered from it", () => {
    const second = {
      ...CHUNK_HIT,
      _uuid: "chunk-2",
      chunk_spans: [30, 40],
    };

    const parents = parentDocumentsOf([CHUNK_HIT, second]);

    expect(parents).toHaveLength(1);
    expect(parents[0]?.["chunk_spans"]).toEqual([
      { start: 10, end: 20, uuid: "chunk-1" },
      { start: 30, end: 40, uuid: "chunk-2" },
    ]);
  });
});

interface RunOptions {
  /** Whether the collection has been chunked. */
  readonly chunked: boolean;
  /** The records the search brings back. */
  readonly items: unknown[];
  /** Whether the check for a chunk collection fails. */
  readonly probeFails?: boolean;
}

/** Run the query tool over one collection and return what it asked and showed. */
async function runTool(options: RunOptions) {
  const requests: CollectionSearchRequest[] = [];
  const frames: Record<string, unknown>[] = [];
  const { service } = makeService({
    collectionPropertyTypes: async (name: string) => SCHEMA[name] ?? {},
    isChunkedCollection: async () => {
      if (options.probeFails) throw new Error("the database is unreachable");
      return options.chunked;
    },
    searchCollection: async (request: CollectionSearchRequest) => {
      requests.push(request);
      return { items: options.items };
    },
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              target_collections: ["Orders"],
              search_type: "keyword",
              search_query: "big orders",
            }),
          },
        },
      ],
    })) as typeof fetch;
  try {
    const outcome = await queryTool({
      service,
      decision: { tool: "query", reasoning: "", fallback: false },
      emit: (frame) => {
        frames.push(frame as Record<string, unknown>);
      },
      userId: "u",
      conversationId: "c",
      queryId: "q",
      query: "big orders",
      searchQuery: "big orders",
      collectionNames: ["Orders"],
      locale: "en",
      messages: getMessages("en"),
      settings: { PROCESSING_MODE: "cloud" },
      embedQuery: async () => [0.1, 0.2],
      baseEndpoint: ENDPOINT,
    });
    const document = frames.find((frame) => frame["type"] === "result");
    const payload = (document?.["payload"] ?? {}) as Record<string, unknown>;
    return {
      requests,
      objects: (payload["objects"] ?? []) as Record<string, unknown>[],
      outcome,
    };
  } finally {
    globalThis.fetch = original;
  }
}

describe("the query tool over a chunked collection", () => {
  it("searches the chunk collection", async () => {
    const { requests } = await runTool({ chunked: true, items: [CHUNK_HIT] });

    expect(requests[0]?.collection_name).toBe(chunkedCollectionName("Orders"));
  });

  it("asks the search for the link back", async () => {
    const { requests } = await runTool({ chunked: true, items: [CHUNK_HIT] });

    expect(requests[0]?.returnReferences).toEqual(["fullDocument"]);
  });

  it("shows the record the chunk came from", async () => {
    const { objects } = await runTool({ chunked: true, items: [CHUNK_HIT] });

    expect(objects[0]).toMatchObject({
      _REF_ID: "parent-1",
      content: "the whole document",
    });
  });

  it("shows the span of the chunk that answered", async () => {
    const { objects } = await runTool({ chunked: true, items: [CHUNK_HIT] });

    expect(objects[0]?.["chunk_spans"]).toEqual([{ start: 10, end: 20, uuid: "chunk-1" }]);
  });

  it("leaves a collection that was never chunked alone", async () => {
    const { requests, objects } = await runTool({ chunked: false, items: [PLAIN_HIT] });

    expect(requests[0]?.collection_name).toBe("Orders");
    expect(requests[0]?.returnReferences).toBeUndefined();
    expect(objects[0]).toMatchObject({ _REF_ID: "plain-1" });
  });

  it("says in the trace which shape the collection was searched in", async () => {
    const { outcome } = await runTool({ chunked: true, items: [CHUNK_HIT] });

    expect(outcome.shape?.collection_shapes).toEqual([{ collection: "Orders", shape: "chunked" }]);
  });

  it("says nothing about the shapes when the collection was plain", async () => {
    const { outcome } = await runTool({ chunked: false, items: [PLAIN_HIT] });

    expect("collection_shapes" in (outcome.shape ?? {})).toBe(false);
  });

  it("a collection that cannot be checked does not fail the turn", async () => {
    const { requests, objects } = await runTool({
      chunked: false,
      items: [PLAIN_HIT],
      probeFails: true,
    });

    expect(requests[0]?.collection_name).toBe("Orders");
    expect(objects[0]).toMatchObject({ _REF_ID: "plain-1" });
  });
});
