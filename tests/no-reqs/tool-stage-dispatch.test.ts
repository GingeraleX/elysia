/**
 * One turn per tool — the dispatch table, exercised tool by tool.
 *
 * `tool-stage.test.ts` pins what every tool does *after* it runs: the
 * tool → leaf hop, the view-environment trace, and their order relative to the
 * answer. It drives those through `retrieve_structured`, which left three
 * handlers — `aggregate`, `visualize` and `web_search` — with no direct test:
 * their page sizes, display types and degradation paths could change without
 * the suite noticing.
 *
 * These cases are characterisation, not design. Every expectation describes
 * what the handler already did when this file was written, so the dispatch
 * table can be moved behind a port (Phase 4) with something to be wrong
 * against, and a future "small cleanup" that drops the table fallback or the
 * degradation path fails here first.
 *
 * The aggregate handler is the exception: it was rewritten to ask the database
 * for the numbers (R9), and its cases describe the path that replaced the
 * page of fifty records.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import type { ChatTurnService } from "../../src/application/chat/chat-turn-port";
import type { CollectionAggregateRequest } from "../../src/infrastructure/weaviate/collection-aggregate";
import { defined } from "../support/narrow";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  payloadOf,
  sseBody,
  stubModel,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers() } } };
const DOCS = [{ weaviate_collection_name: "Docs", name: "Docs" }];

type PageRequest = Parameters<ChatTurnService["getPaginatedCollectionData"]>[0];

let unmute: () => void = () => {};
let restore: () => void = () => {};

/** The web-search tests need a configured deployment; nothing else may leak it. */
const ENV_KEYS = ["SEARXNG_AUTH", "SEARXNG_URL"] as const;
const envSnapshot = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restore();
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/**
 * One turn against a collection called Docs. `overrides` replaces any part of
 * the data port, which is how each tool's retrieval is observed.
 */
async function runTurn(query: string, overrides: Partial<ChatTurnService> = {}) {
  const { service, calls } = makeService({
    getTenantCollections: async () => DOCS,
    ...overrides,
  });
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fp",
      conversation_id: "c",
      query_id: "q",
      query,
      collection_names: ["Docs"],
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
  });
  const framesOf = (type: string) =>
    rec.frames.filter((frame) => frame.type === type).map(payloadOf);
  return {
    rec,
    calls,
    edges: framesOf("edge"),
    results: framesOf("result"),
    statuses: framesOf("status"),
  };
}

/** A fetch stub that answers SearXNG at one URL and the model everywhere else. */
function stubWebFetch(options: { status?: number; results?: Record<string, unknown>[] }): {
  searched: string[];
  bodies: string[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const searched: string[] = [];
  const bodies: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("http://searxng.test")) {
      searched.push(url);
      const status = options.status ?? 200;
      if (status !== 200) return new Response("upstream said no", { status });
      return Response.json({ results: options.results ?? [] });
    }
    const body = typeof init?.body === "string" ? init.body : "";
    bodies.push(body);
    if (!body.includes('"stream":true')) {
      return Response.json({ choices: [{ message: { content: '{"tool":"web_search"}' } }] });
    }
    return new Response(sseBody(["Here is the news."]), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  return {
    searched,
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

describe("aggregate", () => {
  it("should ask the database for the numbers and show them, not a page of records", async () => {
    const aggregates: CollectionAggregateRequest[] = [];
    restore = stubModel(["Sixty rows."], { tool: "aggregate" }).restore;

    const { edges, results, calls } = await runTurn("how many rows are there per month?", {
      aggregateCollection: async (request) => {
        aggregates.push(request);
        return {
          groups: [
            { group: "M1", count: 30, metrics: [{ metric: "COUNT", value: 30 }] },
            { group: "M2", count: 30, metrics: [{ metric: "COUNT", value: 30 }] },
          ],
        };
      },
    });

    // No page of records is fetched any more: the numbers come from the
    // database, computed over every record that matched.
    expect(calls.paginated).toEqual([]);
    expect(aggregates.map((request) => request.collection_name)).toEqual(["Docs"]);

    const table = defined(
      results.find((result) => result.type === "table"),
      "aggregation table",
    );
    expect(table.metadata).toMatchObject({
      collection_name: "Docs",
      return_type: "aggregation",
      output_type: "original",
    });
    // One row per group the database returned — the rows are the statistics,
    // not the records behind them.
    expect(Array.isArray(table.objects) ? table.objects.length : 0).toBe(2);

    // The hop reports every record the aggregation saw, not a sample.
    const hop = defined(
      edges.find((edge) => edge.from === "aggregate"),
      "aggregate → leaf hop",
    );
    expect(hop.to).toBe("aggregate_text_response");
    expect(hop.reset_tree).toBe(false);
    expect(String(hop.reasoning)).toContain("60");
  });

  it("should answer anyway when a collection cannot be read", async () => {
    restore = stubModel(["I could not read the records."], { tool: "aggregate" }).restore;

    const { results, edges, rec } = await runTurn("how many rows are there?", {
      aggregateCollection: async () => {
        throw new Error("weaviate down");
      },
    });

    // Degrade, don't break: no table to show, but the turn still closes with an
    // answer and still explains which branch it took.
    expect(results).toHaveLength(0);
    expect(defined(edges.find((edge) => edge.from === "aggregate")).to).toBe(
      "aggregate_text_response",
    );
    expect(rec.types()).toContain("text/end");
  });
});

describe("visualize", () => {
  it("should build a bar chart when the sample has a label and a number", async () => {
    const pages: PageRequest[] = [];
    restore = stubModel(["Prices went up."], { tool: "visualize" }).restore;

    const { results, edges } = await runTurn("plot the price per month", {
      getPaginatedCollectionData: async (opts) => {
        pages.push(opts);
        return {
          properties: {},
          items: [
            { month: "Jan", price: 12 },
            { month: "Feb", price: 30 },
          ],
        };
      },
    });

    // 40, not 50: a chart cannot show more points than it can label.
    expect(pages.map((page) => page.page_size)).toEqual([40]);

    const chart = defined(
      results.find((result) => result.type === "bar_chart"),
      "bar chart result",
    );
    expect(chart.metadata).toMatchObject({
      collection_name: "Docs",
      return_type: "visualization",
      output_type: "chart",
    });
    const spec = defined(
      Array.isArray(chart.objects) ? chart.objects[0] : undefined,
      "chart spec",
    ) as Record<string, unknown>;
    expect(spec.x_axis_label).toBe("month");
    expect(spec.y_axis_label).toBe("price");
    expect(defined(edges.find((edge) => edge.from === "visualize")).to).toBe(
      "visualize_text_response",
    );
  });

  it("should fall back to a capped table when nothing can be charted", async () => {
    restore = stubModel(["No chart, here are the rows."], { tool: "visualize" }).restore;

    // No short string to label and nothing numeric to measure. 25 rows so the
    // fallback's cap is observable: a chart could show 20, the table shows 20.
    const items = Array.from({ length: 25 }, (_, i) => ({
      content: `${"x".repeat(80)} ${i}`,
      note: "y".repeat(70),
    }));
    const { results } = await runTurn("visualize this", {
      getPaginatedCollectionData: async () => ({ properties: {}, items }),
    });

    expect(results.some((result) => result.type === "bar_chart")).toBe(false);
    const table = defined(
      results.find((result) => result.type === "table"),
      "table fallback",
    );
    expect(table.metadata).toMatchObject({ return_type: "visualization", output_type: "original" });
    expect(Array.isArray(table.objects) ? table.objects.length : 0).toBe(20);
  });
});

describe("web_search", () => {
  beforeEach(() => {
    // The tool is registered only for a deployment that has SearXNG credentials.
    process.env.SEARXNG_AUTH = "user:pass";
    process.env.SEARXNG_URL = "http://searxng.test";
  });

  it("should turn the pages into source cards and give them to the model", async () => {
    const stub = stubWebFetch({
      results: [
        {
          url: "https://example.com/a",
          title: "Example A",
          content: "Snippet A",
          engine: "brave",
        },
      ],
    });
    restore = stub.restore;

    const { results, edges } = await runTurn("search the web for the news");

    const cards = defined(
      results.find((result) => result.type === "document"),
      "web source cards",
    );
    expect(cards.metadata).toMatchObject({ collection_name: "Web", return_type: "objects" });
    const card = defined(
      Array.isArray(cards.objects) ? cards.objects[0] : undefined,
      "source card",
    ) as Record<string, unknown>;
    expect(card.title).toBe("Example A");
    expect(card.url).toBe("https://example.com/a");

    expect(stub.searched).toHaveLength(1);
    expect(defined(stub.searched[0])).toContain("q=search");

    // The pages are the answer's only context — they have to reach the model.
    const answerCall = stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
    expect(answerCall).toContain("https://example.com/a");
    expect(defined(edges.find((edge) => edge.from === "web_search")).to).toBe(
      "web_search_text_response",
    );
  });

  it("should answer from the model's own knowledge when the search fails", async () => {
    const stub = stubWebFetch({ status: 503 });
    restore = stub.restore;

    const { results, statuses, rec } = await runTurn("search the web for the news");

    expect(results.some((result) => result.type === "document")).toBe(false);
    // The failure is surfaced as a status the user can read, not as an empty answer.
    const failed = defined(
      statuses.find((status) => String(status.error ?? "") !== ""),
      "web search failure status",
    );
    expect(String(failed.error)).toContain("503");

    const answerCall = stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
    expect(answerCall).toContain("No results were returned");
    expect(rec.types()).toContain("text/end");
  });
});
