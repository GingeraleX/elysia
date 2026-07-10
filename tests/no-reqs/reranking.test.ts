import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  resolveCloudRerankEndpoint,
  resolveRerankModel,
} from "../../src/domain/inference/model-registry";
import {
  orderByScores,
  type Reranker,
  type RerankPlan,
  type RerankUnavailable,
} from "../../src/domain/reranking";
import { createCloudReranker } from "../../src/application/reranking/cloud-reranker";
import { createLocalReranker } from "../../src/application/reranking/local-reranker";
import {
  createReranker,
  recordText,
  rerankRecords,
} from "../../src/application/reranking/rerank-records";
import { queryTool } from "../../src/application/chat/pipeline/tools/query";
import type { TraceRecorder, TraceStep } from "../../src/domain/trace";
import { getMessages } from "../../src/domain/locales";
import { fetchStub } from "./support/fetch-stub";
import { makeService, payloadOf } from "./support/chat-turn-harness";

const ENV_KEYS = ["ARCANODE_API_KEY"] as const;
const envSnapshot = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The request the stub received. */
interface Seen {
  url: string;
  body: string;
}

function stubFetch(handle: (seen: Seen) => Response | Promise<Response>): {
  seen: Seen[];
  restore: () => void;
} {
  const seen: Seen[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    fetchStub((input, init) => {
      const record: Seen = { url: String(input), body: String(init?.body ?? "") };
      seen.push(record);
      return Promise.resolve(handle(record));
    }),
  );
  return { seen, restore: () => spy.mockRestore() };
}

describe("resolving the tenant's re-ranker", () => {
  it("reads the model of the stack in use", () => {
    expect(resolveRerankModel("cloud", { CLOUD_RERANK_MODEL: "rerank-v3.5" })).toBe("rerank-v3.5");
    expect(
      resolveRerankModel("local", { LOCAL_RERANK_MODEL: "Xenova/ms-marco-MiniLM-L-6-v2" }),
    ).toBe("Xenova/ms-marco-MiniLM-L-6-v2");
  });

  it("treats an empty choice as no re-ranker", () => {
    expect(resolveRerankModel("cloud", {})).toBeNull();
    expect(resolveRerankModel("cloud", { CLOUD_RERANK_MODEL: null })).toBeNull();
    expect(resolveRerankModel("cloud", { CLOUD_RERANK_MODEL: "   " })).toBeNull();
  });

  it("points the cloud stack at the gateway's re-rank API with the tenant's key", () => {
    const resolved = resolveCloudRerankEndpoint("rerank-v3.5", {
      API_KEYS: { arcanode_api_key: "sk-tenant" },
    });
    expect(resolved).toEqual({
      endpoint: {
        url: "https://llm.arcanode.io/v1/rerank",
        apiKey: "sk-tenant",
        model: "rerank-v3.5",
        provider: "arcanode",
      },
    });
  });

  it("refuses a provider that has no re-rank API", () => {
    const resolved = resolveCloudRerankEndpoint("rerank-v3.5", {
      CLOUD_BASE_PROVIDER: "gemini",
      API_KEYS: { gemini_api_key: "sk-gemini" },
    });
    expect(resolved).toEqual({ refusal: "no-endpoint", provider: "gemini" });
  });

  it("needs a credential: a re-rank without a key is refused on every turn", () => {
    delete process.env.ARCANODE_API_KEY;
    const resolved = resolveCloudRerankEndpoint("rerank-v3.5", { API_KEYS: {} });
    expect(resolved).toEqual({ refusal: "no-credential", provider: "arcanode" });
  });
});

describe("ordering the records by the scores", () => {
  it("puts the best score first", () => {
    expect(
      orderByScores(
        ["a", "b", "c"],
        [
          { index: 2, score: 0.9 },
          { index: 0, score: 0.1 },
          { index: 1, score: 0.5 },
        ],
      ),
    ).toEqual(["c", "b", "a"]);
  });

  it("leaves an unscored record at the end, in the order the search found it", () => {
    expect(orderByScores(["a", "b", "c"], [{ index: 2, score: 0.9 }])).toEqual(["c", "a", "b"]);
  });

  it("ignores an index that names no record", () => {
    expect(orderByScores(["a"], [{ index: 7, score: 9 }])).toEqual(["a"]);
    expect(orderByScores(["a"], [{ index: -1, score: 9 }])).toEqual(["a"]);
  });

  it("keeps the first score for a repeated index", () => {
    expect(
      orderByScores(
        ["a", "b"],
        [
          { index: 0, score: 0.2 },
          { index: 0, score: 0.9 },
          { index: 1, score: 0.5 },
        ],
      ),
    ).toEqual(["b", "a"]);
  });
});

describe("the cloud re-ranker", () => {
  const endpoint = {
    url: "https://llm.arcanode.io/v1/rerank",
    apiKey: "sk-test",
    model: "rerank-v3.5",
    provider: "arcanode",
  };

  it("asks the gateway to score the documents against the question", async () => {
    const stub = stubFetch(() =>
      Response.json({
        results: [
          { index: 1, relevance_score: 0.9 },
          { index: 0, relevance_score: 0.1 },
        ],
      }),
    );
    try {
      const reranker = createCloudReranker(endpoint);
      const scores = await reranker.rerank("how much is the deluxe?", ["alpha", "beta"]);
      expect(stub.seen[0]?.url).toBe(endpoint.url);
      expect(JSON.parse(stub.seen[0]?.body ?? "{}")).toEqual({
        model: "rerank-v3.5",
        query: "how much is the deluxe?",
        documents: ["alpha", "beta"],
      });
      expect(scores).toEqual([
        { index: 1, score: 0.9 },
        { index: 0, score: 0.1 },
      ]);
    } finally {
      stub.restore();
    }
  });

  it("drops an entry that names no document or carries no number", async () => {
    const stub = stubFetch(() =>
      Response.json({
        results: [
          { index: 0, relevance_score: 0.4 },
          { index: "one", relevance_score: 0.9 },
          { index: 1, relevance_score: "high" },
        ],
      }),
    );
    try {
      const scores = await createCloudReranker(endpoint).rerank("q", ["alpha", "beta"]);
      expect(scores).toEqual([{ index: 0, score: 0.4 }]);
    } finally {
      stub.restore();
    }
  });

  it("refuses an answer that carries no results", async () => {
    const stub = stubFetch(() => Response.json({ model: "rerank-v3.5" }));
    try {
      await expect(createCloudReranker(endpoint).rerank("q", ["alpha"])).rejects.toThrow(
        /carried no results/,
      );
    } finally {
      stub.restore();
    }
  });
});

describe("the local re-ranker", () => {
  it("scores the documents with the cross-encoder", async () => {
    const seen: { query: string; documents: string[] }[] = [];
    const reranker = createLocalReranker("Xenova/ms-marco-MiniLM-L-6-v2", async (query, docs) => {
      seen.push({ query, documents: docs });
      return docs.map((_, index) => index);
    });
    const scores = await reranker.rerank("how much is the deluxe?", ["alpha", "beta"]);
    expect(seen[0]).toEqual({ query: "how much is the deluxe?", documents: ["alpha", "beta"] });
    expect(scores).toEqual([
      { index: 0, score: 0 },
      { index: 1, score: 1 },
    ]);
    expect(reranker.provider).toBe("local");
  });
});

describe("choosing the tenant's re-ranker", () => {
  it("builds the local one for the local stack", () => {
    const plan = createReranker({
      PROCESSING_MODE: "local",
      LOCAL_RERANK_MODEL: "Xenova/ms-marco-MiniLM-L-6-v2",
    });
    expect(plan.provider).toBe("local");
    expect(plan.model).toBe("Xenova/ms-marco-MiniLM-L-6-v2");
    expect(plan.unavailable).toBeNull();
  });

  it("builds the hosted one for the cloud stack", () => {
    const plan = createReranker({
      PROCESSING_MODE: "cloud",
      CLOUD_RERANK_MODEL: "rerank-v3.5",
      API_KEYS: { arcanode_api_key: "sk-tenant" },
    });
    expect(plan.provider).toBe("arcanode");
    expect(plan.model).toBe("rerank-v3.5");
    expect(plan.unavailable).toBeNull();
  });

  it("builds none when the tenant chose no model", () => {
    const plan = createReranker({ PROCESSING_MODE: "cloud" });
    expect(plan.reranker).toBeNull();
    expect(plan.unavailable).toBe("off");
    expect(createReranker(undefined).unavailable).toBe("off");
  });

  it("says why a hosted re-ranker cannot run", () => {
    delete process.env.ARCANODE_API_KEY;
    expect(
      createReranker({
        PROCESSING_MODE: "cloud",
        CLOUD_BASE_PROVIDER: "gemini",
        CLOUD_RERANK_MODEL: "rerank-v3.5",
        API_KEYS: { gemini_api_key: "sk-gemini" },
      }).unavailable,
    ).toBe("no-endpoint");
    expect(
      createReranker({
        PROCESSING_MODE: "cloud",
        CLOUD_RERANK_MODEL: "rerank-v3.5",
        API_KEYS: {},
      }).unavailable,
    ).toBe("no-credential");
  });
});

describe("the text a re-ranker reads", () => {
  it("reads the heading and the body of a record", () => {
    expect(recordText({ title: "Price list", content: "The deluxe costs 42." })).toBe(
      "Price list\nThe deluxe costs 42.",
    );
  });

  it("reads the body alone when the record names itself in no heading", () => {
    expect(recordText({ content: "The deluxe costs 42." })).toBe("The deluxe costs 42.");
  });
});

describe("re-ranking the records", () => {
  const records = [{ content: "irrelevant" }, { content: "the deluxe costs 42" }];

  const stubReranker = (rerank: Reranker["rerank"]): Reranker => ({
    model: "test-model",
    provider: "test-provider",
    rerank,
  });

  /** A plan around a re-ranker, or around the absence of one. */
  const planFor = (
    reranker: Reranker | null,
    unavailable: RerankUnavailable | null = null,
  ): RerankPlan => ({
    reranker,
    model: reranker?.model ?? null,
    provider: reranker?.provider ?? null,
    unavailable,
  });

  it("leaves the order alone when the tenant chose no re-ranker", async () => {
    const result = await rerankRecords("q", records, planFor(null, "off"));
    expect(result.records).toEqual(records);
    expect(result.outcome).toBe("off");
  });

  it("puts the record the re-ranker preferred first", async () => {
    const reranker = stubReranker(async () => [
      { index: 1, score: 9 },
      { index: 0, score: 1 },
    ]);
    const result = await rerankRecords("q", records, planFor(reranker));
    expect(result.records).toEqual([{ content: "the deluxe costs 42" }, { content: "irrelevant" }]);
    expect(result.outcome).toBe("applied");
  });

  it("keeps the hybrid order when the re-rank fails", async () => {
    const reranker = stubReranker(async () => {
      throw new Error("the gateway refused");
    });
    const result = await rerankRecords("q", records, planFor(reranker));
    expect(result.records).toEqual(records);
    expect(result.outcome).toBe("failed");
  });
});

describe("the retrieval path", () => {
  const CLOUD_SETTINGS = {
    PROCESSING_MODE: "cloud",
    CLOUD_RERANK_MODEL: "rerank-v3.5",
    API_KEYS: { arcanode_api_key: "sk-tenant" },
  };

  const RECORDS = [
    { title: "Opening hours", content: "We open at nine." },
    { title: "Price list", content: "The deluxe costs 42." },
  ];

  /** The cheap model: the one that is asked for the shape of the search. */
  const BASE_ENDPOINT = {
    url: "http://model.test/v1/chat/completions",
    apiKey: "test-key",
    model: "test-model",
    provider: "local",
  };

  async function runQuery(settings: Record<string, unknown> | undefined, recorder?: TraceRecorder) {
    const frames: Record<string, unknown>[] = [];
    const { service } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Docs", name: "Docs" }],
      searchCollection: async () => ({ items: RECORDS }),
    });
    const outcome = await queryTool({
      service,
      decision: { tool: "query", reasoning: "", fallback: false },
      emit: (frame) => {
        frames.push(frame as Record<string, unknown>);
      },
      userId: "u",
      conversationId: "c",
      queryId: "q",
      query: "how much is the deluxe?",
      searchQuery: "how much is the deluxe?",
      collectionNames: ["Docs"],
      locale: "en",
      messages: getMessages("en"),
      settings: settings ?? {},
      embedQuery: async () => undefined,
      baseEndpoint: BASE_ENDPOINT,
      ...(recorder ? { recorder } : {}),
    });
    return { frames, outcome };
  }

  /** A recorder that keeps the steps it is given. */
  function stepRecorder(): { steps: TraceStep[]; recorder: TraceRecorder } {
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

  /** The re-rank step of a turn, if it recorded one. */
  const rerankStep = (steps: TraceStep[]) => steps.find((step) => step.kind === "rerank");

  /** The titles of the source cards the chat shows. */
  const cardTitles = (frames: Record<string, unknown>[]): string[] => {
    const card = frames.find((frame) => frame.type === "result");
    const objects = payloadOf(card ?? {}).objects;
    if (!Array.isArray(objects)) return [];
    return objects.map((object) => String((object as { title?: string }).title ?? ""));
  };

  it("shows the re-ranked records as the source cards", async () => {
    const stub = stubFetch(() => Response.json({ results: [{ index: 1, relevance_score: 0.9 }] }));
    try {
      const { frames } = await runQuery(CLOUD_SETTINGS);
      expect(cardTitles(frames)).toEqual(["Price list", "Opening hours"]);
    } finally {
      stub.restore();
    }
  });

  it("feeds the model the records in the re-ranked order", async () => {
    const stub = stubFetch(() => Response.json({ results: [{ index: 1, relevance_score: 0.9 }] }));
    try {
      const { outcome } = await runQuery(CLOUD_SETTINGS);
      expect(outcome.envRecords.map((record) => record.title)).toEqual([
        "Price list",
        "Opening hours",
      ]);
    } finally {
      stub.restore();
    }
  });

  it("keeps the hybrid order when the tenant chose no re-ranker", async () => {
    const stub = stubFetch(() => Response.json({ results: [] }));
    try {
      const { frames, outcome } = await runQuery({ PROCESSING_MODE: "cloud" });
      // The turn asks the cheap model for the shape of the search; the hosted
      // re-ranker is not called.
      expect(stub.seen.filter((seen) => seen.url.includes("/rerank"))).toHaveLength(0);
      expect(cardTitles(frames)).toEqual(["Opening hours", "Price list"]);
      expect(outcome.envRecords.map((record) => record.title)).toEqual([
        "Opening hours",
        "Price list",
      ]);
    } finally {
      stub.restore();
    }
  });

  it("keeps the hybrid order when the re-rank is refused", async () => {
    const stub = stubFetch(() => new Response("no quota", { status: 429 }));
    try {
      const { frames, outcome } = await runQuery(CLOUD_SETTINGS);
      expect(cardTitles(frames)).toEqual(["Opening hours", "Price list"]);
      expect(outcome.envRecords.map((record) => record.title)).toEqual([
        "Opening hours",
        "Price list",
      ]);
    } finally {
      stub.restore();
    }
  });

  it("records which re-ranker ran", async () => {
    const stub = stubFetch(() => Response.json({ results: [{ index: 1, relevance_score: 0.9 }] }));
    const { steps, recorder } = stepRecorder();
    try {
      await runQuery(CLOUD_SETTINGS, recorder);
      expect(rerankStep(steps)).toMatchObject({
        kind: "rerank",
        model: "rerank-v3.5",
        provider: "arcanode",
        rerank_outcome: "applied",
      });
    } finally {
      stub.restore();
    }
  });

  it("records that no re-ranker was chosen", async () => {
    const { steps, recorder } = stepRecorder();
    await runQuery({ PROCESSING_MODE: "cloud" }, recorder);
    expect(rerankStep(steps)).toMatchObject({ kind: "rerank", rerank_outcome: "off" });
  });

  it("records that the re-rank was refused", async () => {
    const stub = stubFetch(() => new Response("no quota", { status: 429 }));
    const { steps, recorder } = stepRecorder();
    try {
      await runQuery(CLOUD_SETTINGS, recorder);
      expect(rerankStep(steps)).toMatchObject({ kind: "rerank", rerank_outcome: "failed" });
    } finally {
      stub.restore();
    }
  });
});
