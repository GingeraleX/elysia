/**
 * The aggregate tool asks the database for the numbers.
 *
 * The tool used to fetch a page of fifty records and let the model summarise
 * them: a statistic computed over a sample is an estimate, and a reader cannot
 * detect one. These cases pin the opposite — the number in the answer is the
 * number the database computed over every record that matched.
 *
 * The three things that decide what the turn gets are pinned here: the metric,
 * the filter and the group. The filter is the one from the search (R7), so a
 * filter the search understands is a filter the aggregation understands.
 */
import { describe, expect, it } from "bun:test";
import { aggregateTool } from "../../src/application/chat/pipeline/tools/aggregate";
import type { CollectionAggregateRequest } from "../../src/infrastructure/weaviate/collection-aggregate";
import type { AggregateGroup } from "../../src/domain/retrieval/aggregation-result";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";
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

/** A fetch that answers the shape call with the given text. */
function stubFetch(answer: string): { bodies: string[]; restore: () => void } {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as typeof fetch;
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

interface RunOptions {
  /** What the model answered with. */
  readonly answer: string;
  /** The groups the database answers with. */
  readonly groups?: readonly AggregateGroup[];
}

/** Run the aggregate tool and return what it asked the database for. */
async function runTool(options: RunOptions) {
  const requests: CollectionAggregateRequest[] = [];
  const { service, calls } = makeService({
    collectionPropertyTypes: async (name: string) => SCHEMA[name] ?? {},
    aggregateCollection: async (request: CollectionAggregateRequest) => {
      requests.push(request);
      return {
        groups: options.groups ?? [{ count: 17, metrics: [{ metric: "COUNT", value: 17 }] }],
      };
    },
  });
  const stub = stubFetch(options.answer);
  try {
    const outcome = await aggregateTool({
      service,
      decision: { tool: "aggregate", reasoning: "", fallback: false },
      emit: () => {},
      userId: "u",
      conversationId: "c",
      queryId: "q",
      query: "how many orders are over 500",
      searchQuery: "how many orders are over 500",
      collectionNames: ["Orders"],
      locale: "en",
      messages: getMessages("en"),
      settings: {},
      baseEndpoint: ENDPOINT,
    });
    return { outcome, requests, calls, bodies: stub.bodies };
  } finally {
    stub.restore();
  }
}

/** The mean of the price, as the model writes it. */
const MEAN_OF_PRICE = JSON.stringify({
  target_collections: ["Orders"],
  float_property_aggregations: [{ property_name: "primary_value", metrics: ["MEAN"] }],
});

describe("the aggregation the tool asks for", () => {
  it("asks the database to compute the metric the model named", async () => {
    const { requests } = await runTool({ answer: MEAN_OF_PRICE });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.collection_name).toBe("Orders");
    expect(requests[0]?.targets).toEqual([
      { property: "primary_value", metric: "MEAN", kind: "number" },
    ]);
  });

  it("applies the filter the shape asked for", async () => {
    const { requests } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        filter_buckets: [
          {
            operator: "AND",
            filters: [
              { kind: "number", property_name: "primary_value", operator: ">", value: 500 },
            ],
          },
        ],
        float_property_aggregations: [{ property_name: "primary_value", metrics: ["MEAN"] }],
      }),
    });

    // The same compiler the search uses, on the same bucket: one filter
    // language, so a filter the search understands the aggregation understands.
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
  });

  it("asks for one aggregate per group", async () => {
    const { requests, outcome } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        groupby_property: "status",
        float_property_aggregations: [{ property_name: "primary_value", metrics: ["MEAN"] }],
      }),
      groups: [
        {
          group: "open",
          count: 3,
          metrics: [{ property: "primary_value", metric: "MEAN", value: 10 }],
        },
        {
          group: "closed",
          count: 2,
          metrics: [{ property: "primary_value", metric: "MEAN", value: 90 }],
        },
      ],
    });

    expect(requests[0]?.groupBy).toBe("status");
    expect(outcome.extraContext).toContain("open");
    expect(outcome.extraContext).toContain("closed");
  });

  it("never fetches a page of records to summarise", async () => {
    const { calls } = await runTool({ answer: MEAN_OF_PRICE });

    expect(calls.paginated).toEqual([]);
  });

  it("asks the model with the tenant's current schema", async () => {
    const { bodies } = await runTool({ answer: MEAN_OF_PRICE });

    const body = bodies.join("\n");
    expect(body).toContain("Orders");
    expect(body).toContain("primary_value: number");
  });
});

describe("the numbers the answer carries", () => {
  it("carries the number the database computed", async () => {
    const { outcome } = await runTool({
      answer: MEAN_OF_PRICE,
      groups: [
        { count: 17, metrics: [{ property: "primary_value", metric: "MEAN", value: 42.5 }] },
      ],
    });

    expect(outcome.extraContext).toContain("42.5");
    expect(outcome.extraContext).toContain("Orders");
  });

  it("counts every record when the model cannot be reached", async () => {
    const { requests, outcome } = await runTool({ answer: "I would count the orders." });

    expect(requests[0]?.targets).toEqual([{ metric: "COUNT", kind: "number" }]);
    expect(requests[0]?.groupBy).toBeUndefined();
    expect(outcome.extraContext).toContain("17");
  });

  it("refuses a metric the property cannot bear", async () => {
    const { requests } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        text_property_aggregations: [
          { property_name: "primary_value", metrics: ["TOP_OCCURRENCES"] },
        ],
      }),
    });

    // The property is a number, so the metric is refused and the count runs
    // instead: a number the database computed, rather than an answer that is not.
    expect(requests[0]?.targets).toEqual([{ metric: "COUNT", kind: "number" }]);
  });

  it("carries the aggregation the reader will see", async () => {
    const { outcome } = await runTool({
      answer: JSON.stringify({
        target_collections: ["Orders"],
        groupby_property: "status",
        float_property_aggregations: [{ property_name: "primary_value", metrics: ["MEAN"] }],
      }),
      groups: [
        {
          group: "open",
          count: 3,
          metrics: [{ property: "primary_value", metric: "MEAN", value: 10 }],
        },
        {
          group: "closed",
          count: 2,
          metrics: [{ property: "primary_value", metric: "MEAN", value: 90 }],
        },
      ],
    });

    // What was computed, over how many records, and how the records were split:
    // the three facts a reader of a saved turn asks for.
    expect(outcome.aggregation).toEqual({
      collections: ["Orders"],
      metrics: [{ property: "primary_value", metric: "MEAN" }],
      group_by: "status",
      groups: 2,
      count: 5,
    });
  });
});
