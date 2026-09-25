/**
 * The query tool runs the search the shape named.
 *
 * The shape is a decision about how to ask the database; the tool's job is to
 * run it. These cases pin the three things that decide what the turn gets — the
 * mode, the filter and the order — and the two ways the tool must not fail: a
 * model that cannot be reached, and a question with no embedding.
 *
 * The last of those is the one that bites hardest: the tenant's classes carry
 * `vectorizer:"none"`, so a hybrid search without an embedding is refused by
 * the server. A turn that cannot embed its question must ask the database in
 * words.
 */
import { describe, expect, it } from "bun:test";
import { queryTool } from "../../src/application/chat/pipeline/tools/query";
import type { CollectionSearchRequest } from "../../src/infrastructure/weaviate/collection-search";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";
import type { TraceRecorder, TraceStep } from "../../src/domain/trace";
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
  Invoices: { primary_value: "number", status: "text" },
};

/** The settings of a tenant that chose a hosted re-ranker. */
const CLOUD_SETTINGS = {
  PROCESSING_MODE: "cloud",
  CLOUD_RERANK_MODEL: "rerank-v3.5",
  API_KEYS: { arcanode_api_key: "sk-tenant" },
};

/** A fetch that answers the shape call with a text and the re-rank with scores. */
function stubFetch(answer: string): {
  bodies: string[];
  urls: string[];
  restore: () => void;
} {
  const bodies: string[] = [];
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    bodies.push(typeof init?.body === "string" ? init.body : "");
    if (String(input).includes("/rerank")) {
      return Response.json({ results: [{ index: 0, relevance_score: 0.9 }] });
    }
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as typeof fetch;
  return {
    bodies,
    urls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** A recorder that keeps the steps it was given. */
function fakeRecorder(): { recorder: TraceRecorder; steps: TraceStep[] } {
  const steps: TraceStep[] = [];
  return {
    steps,
    recorder: {
      recordStep: (step) => {
        steps.push(step);
      },
      recordCall: () => {},
      completeCall: () => {},
    },
  };
}

interface RunOptions {
  /** What the model answered with. */
  readonly answer: string;
  /** The question's embedding. Absent: the question has none. */
  readonly embed?: number[];
  /** The settings of the turn. */
  readonly settings?: Record<string, unknown>;
  /** The records the search brings back. */
  readonly items?: unknown[];
}

/** The records every search in these cases brings back. */
const RECORDS = [{ title: "Price list", content: "The deluxe costs 42." }];

/** Run the query tool and return what it asked the database for. */
async function runTool(options: RunOptions) {
  const requests: CollectionSearchRequest[] = [];
  const { service } = makeService({
    collectionPropertyTypes: async (name: string) => SCHEMA[name] ?? {},
    searchCollection: async (request: CollectionSearchRequest) => {
      requests.push(request);
      return { items: options.items ?? RECORDS };
    },
  });
  const { recorder, steps } = fakeRecorder();
  const stub = stubFetch(options.answer);
  try {
    const outcome = await queryTool({
      service,
      decision: { tool: "query", reasoning: "", fallback: false },
      emit: () => {},
      userId: "u",
      conversationId: "c",
      queryId: "q",
      query: "orders over 500",
      searchQuery: "orders over 500",
      collectionNames: ["Orders", "Invoices"],
      locale: "en",
      messages: getMessages("en"),
      settings: options.settings ?? { PROCESSING_MODE: "cloud" },
      embedQuery: async () => options.embed,
      baseEndpoint: ENDPOINT,
      recorder,
    });
    return { outcome, requests, steps, bodies: stub.bodies, urls: stub.urls };
  } finally {
    stub.restore();
  }
}

/** The re-rank step of the turn, if it recorded one. */
const rerankStep = (steps: TraceStep[]): TraceStep | undefined =>
  steps.find((step) => step.kind === "rerank");

describe("the search the shape named", () => {
  it("runs the mode, the text and the limit the model wrote", async () => {
    const { requests } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "keyword",
        search_query: "big orders",
        limit: 5,
      }),
      embed: [0.1, 0.2],
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      collection_name: "Orders",
      mode: "keyword",
      query: "big orders",
      limit: 5,
    });
  });

  it("searches only the collections the shape named", async () => {
    const { requests } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Invoices"],
        search_type: "keyword",
        search_query: "big orders",
      }),
      embed: [0.1, 0.2],
    });

    expect(requests.map((request) => request.collection_name)).toEqual(["Invoices"]);
  });

  it("runs a filter-only search with the order the shape asked for", async () => {
    const { requests } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "filter_only",
        sort_by: { property_name: "primary_value", direction: "descending" },
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
        limit: 10,
      }),
    });

    expect(requests[0]).toMatchObject({
      mode: "filterOnly",
      limit: 10,
      sort: { property: "primary_value", ascending: false },
    });
  });

  it("applies the filter the shape asked for", async () => {
    const { requests, outcome } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "filter_only",
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
      }),
    });

    expect(requests[0]?.filter).toEqual({
      kind: "and",
      filters: [
        {
          kind: "clause",
          target: { kind: "property", name: "primary_value", length: false },
          operator: "greaterThan",
          value: 500,
        },
      ],
    });
    expect(outcome.filter?.text).toContain("greater_than(500)");
  });

  it("does not re-rank a filter-only search: the order is the answer", async () => {
    const { urls, steps } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "filter_only",
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
      }),
      settings: CLOUD_SETTINGS,
    });

    expect(urls.filter((url) => url.includes("/rerank"))).toEqual([]);
    expect(rerankStep(steps)).toMatchObject({ kind: "rerank", rerank_outcome: "off" });
  });

  it("re-ranks a search that ranks by relevance", async () => {
    const { urls, steps } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "keyword",
        search_query: "big orders",
      }),
      embed: [0.1, 0.2],
      settings: CLOUD_SETTINGS,
    });

    expect(urls.filter((url) => url.includes("/rerank"))).toHaveLength(1);
    expect(rerankStep(steps)).toMatchObject({ kind: "rerank", rerank_outcome: "applied" });
  });

  it("asks the model with the tenant's current schema", async () => {
    const { bodies } = await runTool({
      answer: JSON.stringify({ target_collections: ["Orders"], search_type: "keyword" }),
      embed: [0.1, 0.2],
    });

    const body = bodies.join("\n");
    expect(body).toContain("Orders");
    expect(body).toContain("primary_value: number");
  });
});

describe("the search that runs when the shape does not", () => {
  it("runs the fixed search when the model answers with prose", async () => {
    const { requests } = await runTool({
      answer: "I would look for the large orders.",
      embed: [0.1, 0.2],
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      collection_name: "Orders",
      mode: "hybrid",
      query: "orders over 500",
      limit: 20,
    });
  });

  it("runs a keyword search when the question has no embedding", async () => {
    const { requests } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "hybrid",
        search_query: "big orders",
      }),
    });

    expect(requests[0]).toMatchObject({ mode: "keyword" });
  });

  it("runs a keyword search when the fixed search has no embedding either", async () => {
    const { requests } = await runTool({ answer: "I would look for the large orders." });

    expect(requests[0]).toMatchObject({ mode: "keyword" });
  });
});

describe("the shape the tool reports", () => {
  it("carries the collections, the mode and the limit the search ran with", async () => {
    const { outcome } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "keyword",
        search_query: "big orders",
        limit: 5,
      }),
      embed: [0.1, 0.2],
    });

    expect(outcome.shape).toEqual({
      collections: ["Orders"],
      search_type: "keyword",
      limit: 5,
    });
  });

  it("carries the order the shape asked for", async () => {
    const { outcome } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "filter_only",
        sort_by: { property_name: "primary_value", direction: "descending" },
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
      }),
    });

    expect(outcome.shape?.sort).toEqual({ property: "primary_value", direction: "descending" });
  });

  it("carries the mode it was asked for when the question had no embedding", async () => {
    // The question could not be embedded, so the hybrid search could not run and
    // the search was asked in words. Both modes are facts the reader needs.
    const { outcome } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        search_type: "hybrid",
        search_query: "big orders",
      }),
    });

    expect(outcome.shape).toMatchObject({ search_type: "keyword", asked_type: "hybrid" });
  });

  it("carries why the model's own shape was not used", async () => {
    const { outcome } = await runTool({ answer: "I would look for the large orders." });

    expect(outcome.shape?.fallback).toBe("unreadable");
  });
});
