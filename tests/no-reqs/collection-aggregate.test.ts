/**
 * The aggregation — how a turn's question reaches the database for a number.
 *
 * Upstream's `_execute_aggregation_over_all` (util.py 1069) asks the database
 * to compute the statistics and brings the numbers back. Nothing is sampled
 * and nothing is summarised on the way: the number in the answer is the number
 * the database computed.
 *
 * These cases drive the aggregation through its port, so the module that talks
 * to Weaviate is exercised without a cluster: the fake client records which
 * aggregate was asked for, what it was given, and answers with the numbers a
 * database would have computed.
 */
import { describe, expect, it } from "bun:test";
import { CollectionAggregate } from "../../src/infrastructure/weaviate/collection-aggregate";
import type { WeaviateQueryPort } from "../../src/infrastructure/weaviate/tenant-repository";
import type { CompiledFilter } from "../../src/domain/retrieval/filter-compiler";
import type { AggregationTarget } from "../../src/domain/retrieval/aggregation-shape";
import { propertyFilter, timeFilter, type FakeFilterValue } from "./support/weaviate-filter-double";

/** The aggregates the client can be asked for. */
type AggregateMethod = "overAll" | "groupBy.overAll";

/** One aggregate the client was asked for. */
interface RecordedAggregate {
  method: AggregateMethod;
  options: Record<string, unknown>;
}

/** What the client answers an aggregate with. */
interface FakeAggregate {
  properties: Record<string, Record<string, unknown>>;
  totalCount: number;
  groupedBy?: { prop: string; value: string | number | boolean };
}

/** The filter of a question about a number. */
const NUMBER_FILTER: CompiledFilter = {
  kind: "clause",
  target: { kind: "property", name: "primary_value", length: false },
  operator: "greaterThan",
  value: 500,
};

/** The mean of a number property. */
const MEAN_OF_PRICE: AggregationTarget = { property: "price", metric: "MEAN", kind: "number" };

/**
 * A client that records the aggregates it was asked for.
 *
 * The client's search methods throw: an aggregation that searched for records
 * instead of computing over them would be the defect this whole item exists to
 * remove, so the double refuses to let it happen quietly.
 */
function fakePort(recorded: RecordedAggregate[], answers: FakeAggregate[]): WeaviateQueryPort {
  let asked = 0;
  const client = {
    collections: {
      get: (_name: string) => ({
        filter: {
          byProperty: (property: string, length?: boolean) => propertyFilter(property, length),
          byCreationTime: () => timeFilter(),
        },
        aggregate: {
          overAll: async (options: Record<string, unknown> = {}) => {
            asked += 1;
            if (asked > 1) throw new Error("the client was asked twice");
            recorded.push({ method: "overAll", options });
            return answers[0] ?? { properties: {}, totalCount: 0 };
          },
          groupBy: {
            overAll: async (options: Record<string, unknown> = {}) => {
              recorded.push({ method: "groupBy.overAll", options });
              return answers;
            },
          },
        },
        query: {
          hybrid: async (): Promise<never> => {
            throw new Error("an aggregation must not search for records");
          },
          bm25: async (): Promise<never> => {
            throw new Error("an aggregation must not search for records");
          },
          nearVector: async (): Promise<never> => {
            throw new Error("an aggregation must not search for records");
          },
          fetchObjects: async (): Promise<never> => {
            throw new Error("an aggregation must not search for records");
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

describe("the aggregation", () => {
  it("asks the collection to aggregate over everything", async () => {
    const recorded: RecordedAggregate[] = [];
    await new CollectionAggregate(fakePort(recorded, [])).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE],
    });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.method).toBe("overAll");
  });

  it("asks for the metric it was given, in the client's own words", async () => {
    const recorded: RecordedAggregate[] = [];
    await new CollectionAggregate(fakePort(recorded, [])).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE],
    });

    expect(recorded[0]?.options["returnMetrics"]).toEqual([
      { kind: "number", propertyName: "price", mean: true },
    ]);
  });

  it("carries the filter it was given", async () => {
    const recorded: RecordedAggregate[] = [];
    await new CollectionAggregate(fakePort(recorded, [])).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE],
      filter: NUMBER_FILTER,
    });

    const filter = recorded[0]?.options["filters"] as FakeFilterValue | undefined;
    expect(filter?.operator).toBe("GreaterThan");
    expect(filter?.target?.property).toBe("primary_value");
    expect(filter?.value).toBe(500);
  });

  it("asks for no filter when the question named none", async () => {
    const recorded: RecordedAggregate[] = [];
    await new CollectionAggregate(fakePort(recorded, [])).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE],
    });

    expect(recorded[0]?.options["filters"]).toBeUndefined();
  });

  it("asks for one aggregate per group", async () => {
    const recorded: RecordedAggregate[] = [];
    const answers: FakeAggregate[] = [
      {
        properties: { price: { mean: 10 } },
        totalCount: 3,
        groupedBy: { prop: "status", value: "open" },
      },
      {
        properties: { price: { mean: 90 } },
        totalCount: 2,
        groupedBy: { prop: "status", value: "closed" },
      },
    ];
    const result = await new CollectionAggregate(fakePort(recorded, answers)).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE],
      groupBy: "status",
    });

    expect(recorded[0]?.method).toBe("groupBy.overAll");
    expect(recorded[0]?.options["groupBy"]).toEqual({ property: "status", limit: 200 });
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0]?.group).toBe("open");
    expect(result.groups[1]?.group).toBe("closed");
  });

  it("brings the numbers back", async () => {
    const recorded: RecordedAggregate[] = [];
    const answers: FakeAggregate[] = [
      { properties: { price: { mean: 42.5, sum: 850 } }, totalCount: 20 },
    ];
    const result = await new CollectionAggregate(fakePort(recorded, answers)).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE, { property: "price", metric: "SUM", kind: "number" }],
    });

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.count).toBe(20);
    expect(result.groups[0]?.metrics).toEqual([
      { property: "price", metric: "MEAN", value: 42.5 },
      { property: "price", metric: "SUM", value: 850 },
    ]);
  });

  it("counts every record when the metric names no property", async () => {
    const recorded: RecordedAggregate[] = [];
    const answers: FakeAggregate[] = [{ properties: {}, totalCount: 17 }];
    const result = await new CollectionAggregate(fakePort(recorded, answers)).aggregate({
      collection_name: "Orders",
      targets: [{ metric: "COUNT", kind: "number" }],
    });

    expect(result.groups[0]?.count).toBe(17);
    expect(result.groups[0]?.metrics).toEqual([{ metric: "COUNT", value: 17 }]);
  });

  it("reads the top occurrences of a text property", async () => {
    const recorded: RecordedAggregate[] = [];
    const answers: FakeAggregate[] = [
      {
        properties: {
          status: {
            count: 5,
            topOccurrences: [
              { occurs: 3, value: "open" },
              { occurs: 2, value: "closed" },
            ],
          },
        },
        totalCount: 5,
      },
    ];
    const result = await new CollectionAggregate(fakePort(recorded, answers)).aggregate({
      collection_name: "Orders",
      targets: [{ property: "status", metric: "TOP_OCCURRENCES", kind: "text" }],
    });

    expect(result.groups[0]?.metrics).toEqual([
      {
        property: "status",
        metric: "TOP_OCCURRENCES",
        occurrences: [
          { value: "open", count: 3 },
          { value: "closed", count: 2 },
        ],
      },
    ]);
  });

  it("asks the collection for no vector", async () => {
    const recorded: RecordedAggregate[] = [];
    await new CollectionAggregate(fakePort(recorded, [])).aggregate({
      collection_name: "Orders",
      targets: [MEAN_OF_PRICE],
    });

    // The double's search methods throw, so reaching this line is the proof
    // that the aggregation asked for numbers rather than for records.
    expect(recorded[0]?.method).toBe("overAll");
    expect(recorded[0]?.options["vector"]).toBeUndefined();
    expect(recorded[0]?.options["query"]).toBeUndefined();
  });
});
