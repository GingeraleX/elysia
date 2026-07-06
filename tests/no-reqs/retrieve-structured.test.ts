/**
 * The structured retrieval picks a strategy, and each strategy retrieves in its
 * own way.
 *
 * Upstream lets the model choose *what kind of thing* to retrieve
 * (`elysia/tools/retrieval/objects.py`): a message, a conversation, a document
 * or an aggregation. This app had one generic retriever that fetched a page of
 * rows and showed them as cards, so a question about a conversation was
 * answered from a table of rows and a question about a number was answered from
 * a sample rather than from a measurement.
 *
 * These cases pin the three things that decide what the turn gets:
 *
 *   - the model chooses, and the choice is the strategy that runs;
 *   - each strategy retrieves in its own way — the messages in the words, the
 *     conversation at thread level, the documents through the shape of the
 *     search, the numbers from the database itself;
 *   - a strategy the tenant's data cannot support is not offered at all, and a
 *     model that names one anyway is refused by name.
 */
import { describe, expect, it } from "bun:test";
import { retrieveStructuredTool } from "../../src/application/chat/pipeline/tools/retrieve-structured";
import type { CollectionSearchRequest } from "../../src/infrastructure/weaviate/collection-search";
import type { CollectionAggregateRequest } from "../../src/infrastructure/weaviate/collection-aggregate";
import type { AggregateGroup } from "../../src/domain/retrieval/aggregation-result";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";
import type { AgentDecision } from "../../src/application/agents/agent-decision";
import { getMessages } from "../../src/domain/locales";
import { makeService, payloadOf } from "./support/chat-turn-harness";

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

/** A collection of messages: it names its conversations and its messages. */
const THREAD_SCHEMA: Record<string, PropertyTypes> = {
  Messages: {
    conversation_id: "text",
    message_id: "text",
    content: "text",
    author: "text",
    timestamp: "text",
  },
};

/** A collection of orders: it names no thread at all. */
const PLAIN_SCHEMA: Record<string, PropertyTypes> = {
  Orders: { primary_value: "number", status: "text" },
};

/** The messages of one conversation. */
const MESSAGES = [
  {
    conversation_id: "c1",
    message_id: "1",
    content: "the invoice is late",
    author: "ann",
    timestamp: "2026-01-01",
  },
  {
    conversation_id: "c1",
    message_id: "2",
    content: "we will pay it on friday",
    author: "bob",
    timestamp: "2026-01-02",
  },
];

/** What the model answers with, per kind of call. */
interface Answers {
  /** The call that picks the strategy. */
  readonly strategy?: string;
  /** The call that shapes the search. */
  readonly shape?: string;
  /** The call that shapes the aggregation. */
  readonly aggregation?: string;
}

/**
 * A fetch that answers each kind of call with its own answer.
 *
 * The calls are told apart by the prompt they carry: the strategy prompt says
 * what it is for, and so do the two shape prompts.
 */
function stubFetch(answers: Answers): { bodies: string[]; restore: () => void } {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    bodies.push(body);
    const content = answerFor(body, answers);
    return Response.json({ choices: [{ message: { content } }] });
  }) as typeof fetch;
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** The answer the given prompt gets. */
function answerFor(body: string, answers: Answers): string {
  if (body.includes("choosing how a database should be read")) {
    return answers.strategy ?? '{"strategy":"document"}';
  }
  if (body.includes("database analyst")) {
    return answers.aggregation ?? '{"target_collections":["Orders"]}';
  }
  if (body.includes("database query builder")) {
    return (
      answers.shape ??
      '{"target_collections":["Orders"],"search_type":"keyword","search_query":"orders"}'
    );
  }
  return "{}";
}

interface RunOptions {
  /** What the model answers with. */
  readonly answers?: Answers;
  /** The schema of the collections. */
  readonly schema?: Record<string, PropertyTypes>;
  /** The collections of the turn. */
  readonly collections?: readonly string[];
  /** The card the request asked for. */
  readonly displayHint?: AgentDecision["displayHint"];
  /** The records a search brings back. */
  readonly items?: unknown[];
  /** The groups an aggregation brings back. */
  readonly groups?: readonly AggregateGroup[];
}

/** Run the structured retrieval and return what it did. */
async function runTool(options: RunOptions = {}) {
  const schema = options.schema ?? THREAD_SCHEMA;
  const searches: CollectionSearchRequest[] = [];
  const aggregations: CollectionAggregateRequest[] = [];
  const { service } = makeService({
    collectionPropertyTypes: async (name: string) => schema[name] ?? {},
    searchCollection: async (request: CollectionSearchRequest) => {
      searches.push(request);
      return { items: options.items ?? MESSAGES };
    },
    aggregateCollection: async (request: CollectionAggregateRequest) => {
      aggregations.push(request);
      return { groups: options.groups ?? [] };
    },
  });
  const stub = stubFetch(options.answers ?? {});
  const frames: Record<string, unknown>[] = [];
  try {
    const outcome = await retrieveStructuredTool({
      service,
      decision: {
        tool: "retrieve_structured",
        reasoning: "",
        fallback: false,
        ...(options.displayHint === undefined ? {} : { displayHint: options.displayHint }),
      },
      emit: (frame) => {
        frames.push(frame as Record<string, unknown>);
      },
      userId: "u",
      conversationId: "c",
      queryId: "q",
      query: "what did they say about the invoice",
      searchQuery: "what did they say about the invoice",
      collectionNames: [...(options.collections ?? ["Messages"])],
      locale: "en",
      messages: getMessages("en"),
      settings: { PROCESSING_MODE: "cloud" },
      embedQuery: async () => [0.1, 0.2],
      baseEndpoint: ENDPOINT,
    });
    return { outcome, searches, aggregations, frames, bodies: stub.bodies };
  } finally {
    stub.restore();
  }
}

/** The payload of the first result frame, or an empty one. */
function resultPayload(frames: readonly Record<string, unknown>[]): Record<string, unknown> {
  const frame = frames.find((one) => one["type"] === "result");
  return frame === undefined ? {} : payloadOf(frame);
}

/** The objects of the first result frame. */
function resultObjects(frames: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const objects = resultPayload(frames)["objects"];
  return Array.isArray(objects) ? (objects as Record<string, unknown>[]) : [];
}

describe("the strategy the model selects", () => {
  it("is the strategy the model chose", async () => {
    const { outcome } = await runTool({ answers: { strategy: '{"strategy":"message"}' } });

    expect(outcome.strategy).toEqual({ strategy: "message" });
  });

  it("is the retrieval that runs", async () => {
    const { searches, frames } = await runTool({
      answers: { strategy: '{"strategy":"message"}' },
    });

    // The message strategy searches in the words, and it shows the messages.
    expect(searches[0]?.mode).toBe("keyword");
    expect(resultPayload(frames)["type"]).toBe("message");
  });

  it("is told to the reader", async () => {
    const { outcome } = await runTool({ answers: { strategy: '{"strategy":"conversation"}' } });

    // The reasoning entry names the strategy, so the reader knows what was read.
    expect(outcome.toolMessage).toContain("conversation");
  });
});

describe("each strategy retrieves in its own way", () => {
  it("the message strategy searches in the words", async () => {
    const { searches } = await runTool({ answers: { strategy: '{"strategy":"message"}' } });

    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ collection_name: "Messages", mode: "keyword" });
  });

  it("the conversation strategy fetches the whole thread", async () => {
    const { searches, frames } = await runTool({
      answers: { strategy: '{"strategy":"conversation"}' },
    });

    // The messages are found first, and then the thread they belong to is
    // fetched with a filter on the conversation itself.
    expect(searches.map((search) => search.mode)).toEqual(["keyword", "filterOnly"]);
    expect(searches[1]?.filter).toEqual({
      kind: "clause",
      target: { kind: "property", name: "conversation_id", length: false },
      operator: "equal",
      value: "c1",
    });
    expect(resultPayload(frames)["type"]).toBe("conversation");
  });

  it("the conversation strategy shows the thread with the answer marked", async () => {
    const { frames } = await runTool({ answers: { strategy: '{"strategy":"conversation"}' } });

    const objects = resultObjects(frames);
    expect(objects).toHaveLength(1);
    expect(objects[0]?.["conversation_id"]).toBe("c1");
    const messages = objects[0]?.["messages"] as Record<string, unknown>[];
    expect(messages.map((message) => message["message_id"])).toEqual(["1", "2"]);
    // The message that matched is the one the reader is pointed at.
    expect(messages.map((message) => message["relevant"])).toEqual([true, false]);
  });

  it("the document strategy runs the search the shape named", async () => {
    const { searches } = await runTool({
      answers: {
        strategy: '{"strategy":"document"}',
        shape:
          '{"target_collections":["Orders"],"search_type":"hybrid","search_query":"big orders"}',
      },
      schema: PLAIN_SCHEMA,
      collections: ["Orders"],
    });

    expect(searches[0]).toMatchObject({
      collection_name: "Orders",
      mode: "hybrid",
      query: "big orders",
    });
  });

  it("the document strategy shows the card the request asked for", async () => {
    const { frames } = await runTool({
      answers: {
        strategy: '{"strategy":"document"}',
        shape: '{"target_collections":["Orders"],"search_type":"keyword","search_query":"orders"}',
      },
      schema: PLAIN_SCHEMA,
      collections: ["Orders"],
      displayHint: "table",
    });

    expect(resultPayload(frames)["type"]).toBe("table");
  });

  it("the aggregate strategy asks the database for the numbers", async () => {
    const { aggregations, frames } = await runTool({
      answers: {
        strategy: '{"strategy":"aggregate"}',
        aggregation:
          '{"target_collections":["Orders"],"float_property_aggregations":[{"property_name":"primary_value","metrics":["MEAN"]}]}',
      },
      schema: PLAIN_SCHEMA,
      collections: ["Orders"],
      groups: [{ count: 3, metrics: [{ property: "primary_value", metric: "MEAN", value: 12 }] }],
    });

    expect(aggregations).toHaveLength(1);
    expect(aggregations[0]?.collection_name).toBe("Orders");
    // The metric the model asked for is the metric the database was asked for.
    expect(aggregations[0]?.targets).toEqual([
      { property: "primary_value", metric: "MEAN", kind: "number" },
    ]);
    // And the number it computed is shown as a table.
    expect(resultPayload(frames)["type"]).toBe("table");
    expect(resultObjects(frames)[0]?.["MEAN of primary_value"]).toBe(12);
  });
});

describe("a strategy the data cannot bear", () => {
  it("is not offered", async () => {
    const { bodies } = await runTool({
      answers: { strategy: '{"strategy":"document"}' },
      schema: PLAIN_SCHEMA,
      collections: ["Orders"],
    });

    const prompt = bodies.find((body) => body.includes("choosing how a database should be read"));
    expect(prompt).toBeDefined();
    // The collection names no conversation and no message, so the thread
    // strategies are not on the table.
    expect(prompt ?? "").not.toContain("- conversation");
    expect(prompt ?? "").not.toContain("- message");
    expect(prompt ?? "").toContain("- document");
  });

  it("is refused when the model names it anyway", async () => {
    const { outcome, searches } = await runTool({
      answers: { strategy: '{"strategy":"conversation"}' },
      schema: PLAIN_SCHEMA,
      collections: ["Orders"],
    });

    // The turn retrieves documents instead, and says why.
    expect(outcome.strategy).toEqual({ strategy: "document", fallback: "unavailableStrategy" });
    expect(searches[0]?.mode).not.toBe("filterOnly");
  });
});
