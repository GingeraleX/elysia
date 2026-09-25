/**
 * The authoring of a query shape — the model call, and what happens when it fails.
 *
 * The shape is a decision, not an answer, so it is asked of the cheap model and
 * a model that cannot be reached must not end the turn: the search the turn
 * always ran is a working search, and a turn that answers from it is a turn
 * that answers.
 */
import { describe, expect, it } from "bun:test";
import { authorQueryShape } from "../../src/application/chat/pipeline/tools/query-shape";
import type { PromptCollection } from "../../src/domain/brain/query-shape-prompt";
import type { RawCall, TraceRecorder } from "../../src/domain/trace";

const COLLECTIONS: PromptCollection[] = [
  { name: "Orders", propertyTypes: { primary_value: "number", status: "text" } },
];

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

const SHAPE_ANSWER = JSON.stringify({
  target_collections: ["Orders"],
  search_type: "filter_only",
  search_query: "big orders",
  sort_by: { property_name: "primary_value", direction: "descending" },
  filter_buckets: [
    {
      operator: "AND",
      filters: [{ kind: "number", property_name: "primary_value", operator: ">", value: 500 }],
    },
  ],
  limit: 10,
});

/** A fetch that answers every call with one text, and records what it was asked. */
function stubFetch(answer: string, status = 200): { bodies: string[]; restore: () => void } {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(typeof init?.body === "string" ? init.body : "");
    if (status !== 200) return new Response("refused", { status });
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as typeof fetch;
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** A recorder that keeps the calls it was given. */
function fakeRecorder(): { recorder: TraceRecorder; calls: RawCall[] } {
  const calls: RawCall[] = [];
  const recorder: TraceRecorder = {
    recordStep: () => {},
    recordCall: (call) => calls.push(call),
    completeCall: () => {},
  };
  return { recorder, calls };
}

describe("the authored shape", () => {
  it("is the shape the model wrote", async () => {
    const stub = stubFetch(SHAPE_ANSWER);
    try {
      const outcome = await authorQueryShape({
        endpoint: ENDPOINT,
        question: "orders over 500",
        collections: COLLECTIONS,
      });

      expect(outcome.authored).toBe(true);
      expect(outcome.shape.collections).toEqual(["Orders"]);
      expect(outcome.shape.searchType).toBe("filterOnly");
      expect(outcome.shape.limit).toBe(10);
      expect(outcome.shape.filters).toHaveLength(1);
    } finally {
      stub.restore();
    }
  });

  it("asks the model with the tenant's current schema", async () => {
    const stub = stubFetch(SHAPE_ANSWER);
    try {
      await authorQueryShape({
        endpoint: ENDPOINT,
        question: "orders over 500",
        collections: COLLECTIONS,
      });

      const body = stub.bodies.join("\n");
      expect(body).toContain("Orders");
      expect(body).toContain("primary_value: number");
      expect(body).toContain("target_collections");
    } finally {
      stub.restore();
    }
  });

  it("falls back to the fixed search when the model answers with prose", async () => {
    const stub = stubFetch("I would look for the large orders.");
    try {
      const outcome = await authorQueryShape({
        endpoint: ENDPOINT,
        question: "orders over 500",
        collections: COLLECTIONS,
      });

      expect(outcome.authored).toBe(false);
      expect(outcome.fallback).toBe("unreadable");
      expect(outcome.shape.searchType).toBe("hybrid");
      expect(outcome.shape.filters).toEqual([]);
    } finally {
      stub.restore();
    }
  });

  it("falls back to the fixed search when the model refuses", async () => {
    const stub = stubFetch("refused", 500);
    try {
      const outcome = await authorQueryShape({
        endpoint: ENDPOINT,
        question: "orders over 500",
        collections: COLLECTIONS,
      });

      expect(outcome.authored).toBe(false);
      expect(outcome.fallback).toBe("unavailable");
      expect(outcome.shape.searchType).toBe("hybrid");
    } finally {
      stub.restore();
    }
  });

  it("falls back to the fixed search when there is no model to ask", async () => {
    const stub = stubFetch(SHAPE_ANSWER);
    try {
      const outcome = await authorQueryShape({
        endpoint: { ...ENDPOINT, url: "" },
        question: "orders over 500",
        collections: COLLECTIONS,
      });

      expect(outcome.authored).toBe(false);
      expect(outcome.fallback).toBe("unavailable");
      expect(stub.bodies).toEqual([]);
    } finally {
      stub.restore();
    }
  });

  it("records the call it made", async () => {
    const stub = stubFetch(SHAPE_ANSWER);
    const { recorder, calls } = fakeRecorder();
    try {
      await authorQueryShape({
        endpoint: ENDPOINT,
        question: "orders over 500",
        collections: COLLECTIONS,
        recorder,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.kind).toBe("query_shape");
      expect(calls[0]?.model).toBe("test-model");
    } finally {
      stub.restore();
    }
  });
});
