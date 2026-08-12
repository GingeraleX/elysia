/**
 * Feedback — votes, their aggregates, and the evaluation board's listing.
 *
 * Characterisation: written and run GREEN against WeaviateService before the
 * store was extracted, so these assertions describe the behaviour that already
 * existed. The two collaborators the vote logic reaches for (tenant resolution
 * and the conversation transcript) are stubbed at module level, which leaves the
 * feedback code itself entirely real.
 *
 * The rules worth stating up front, because each is easy to break:
 *   - a vote is keyed by (user, conversation, query) and re-voting replaces the
 *     previous row rather than adding a second one;
 *   - a vote without a tenant is tagged with the voter's tenant, and an
 *     unresolvable voter still votes (empty tenant, repaired at list time);
 *   - listing is tenant-scoped before the transcript join, and legacy rows
 *     without a tenant are resolved and patched in the background;
 *   - the transcript join falls back to "by conversation id" when the voter does
 *     not own the transcript (a guest votes, then signs in).
 */
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { at, defined } from "../support/narrow";

interface Stored {
  uuid: string;
  properties: Record<string, unknown>;
}

interface Turn {
  query_id?: string;
  role?: string;
  content?: string;
  timestamp?: string;
  duration_ms?: number;
  base_model?: string;
  complex_model?: string;
  tool?: string;
  reasoning?: string;
  collections?: unknown;
}

interface Recorder {
  queries: Array<{ name: string; options: Record<string, unknown> }>;
  inserts: Array<{ name: string; properties: Record<string, unknown> }>;
  updates: Array<{ id: string; properties: Record<string, unknown> }>;
  deletes: string[];
}

let db: { feedback: Stored[]; conversation: Stored[] };
let recorder: Recorder;
let tenantOf: (userId: string) => Promise<string>;
let failNextFeedbackQuery: boolean;
let loadTreeImpl: (userId: string, conversationId: string) => Promise<Turn[]>;

type Filter = { property: string; value: unknown } | { operator: string; filters: Filter[] };

function matches(row: Stored, filter?: Filter): boolean {
  if (!filter) return true;
  if ("operator" in filter) return filter.filters.every((child) => matches(row, child));
  return row.properties[filter.property] === filter.value;
}

function makeClient() {
  return {
    collections: {
      get: (name: string) => {
        const rows = name === "Feedback" ? db.feedback : db.conversation;
        return {
          filter: {
            byProperty: (property: string) => ({
              equal: (value: unknown) => ({ property, value }),
            }),
          },
          query: {
            fetchObjects: async (options: { filters?: Filter; limit?: number } = {}) => {
              if (failNextFeedbackQuery && name === "Feedback") {
                failNextFeedbackQuery = false;
                throw new Error("connection reset");
              }
              recorder.queries.push({ name, options });
              const found = rows.filter((row) => matches(row, options.filters));
              return {
                objects: options.limit === undefined ? found : found.slice(0, options.limit),
              };
            },
          },
          data: {
            insert: async (object: { properties: Record<string, unknown> }) => {
              recorder.inserts.push({ name, properties: object.properties });
              return "new-uuid";
            },
            update: async (object: { id: string; properties: Record<string, unknown> }) => {
              recorder.updates.push(object);
              return object;
            },
            deleteById: async (id: string) => {
              recorder.deletes.push(id);
              return true;
            },
          },
        };
      },
    },
  };
}

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => makeClient(),
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

void mock.module("../../src/infrastructure/weaviate/tenant-repository", () => ({
  TenantRepository: class {
    async resolveTenantForUser(userId: string) {
      return tenantOf(userId);
    }
  },
}));

void mock.module("../../src/infrastructure/weaviate/conversation-repository", () => ({
  ConversationRepository: class {
    async loadTree(userId: string, conversationId: string) {
      return loadTreeImpl(userId, conversationId);
    }
  },
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

const service = (): InstanceType<typeof WeaviateService> =>
  new WeaviateService("http://weaviate.test:8080");

const insertOf = (index = 0): Record<string, unknown> =>
  at(recorder.inserts, index, "insert").properties;

beforeEach(() => {
  db = { feedback: [], conversation: [] };
  recorder = { queries: [], inserts: [], updates: [], deletes: [] };
  tenantOf = async () => "tenant-default";
  failNextFeedbackQuery = false;
  loadTreeImpl = async () => [];
});

describe("saveFeedback", () => {
  it("tags the vote with the tenant it was given and composes its row", async () => {
    const before = Date.now();

    await service().saveFeedback({
      user_id: "u1",
      conversation_id: "c1",
      query_id: "q1",
      feedback: 2,
      tenant_id: "t1",
    });

    expect(recorder.inserts).toHaveLength(1);
    const row = insertOf();
    expect(row.uuid).toBe("u1-c1-q1");
    expect(row.user_id).toBe("u1");
    expect(row.tenant_id).toBe("t1");
    expect(row.conversation_id).toBe("c1");
    expect(row.query_id).toBe("q1");
    expect(row.feedback).toBe(2);
    expect(Math.abs(Date.parse(String(row.created_at)) - before)).toBeLessThan(5000);
    expect(recorder.deletes).toEqual([]);
  });

  it("resolves the voter's tenant when the caller did not supply one", async () => {
    tenantOf = async (userId) => (userId === "u1" ? "t1" : "other");

    await service().saveFeedback({
      user_id: "u1",
      conversation_id: "c1",
      query_id: "q1",
      feedback: 1,
    });

    expect(insertOf().tenant_id).toBe("t1");
  });

  it("still records the vote when the tenant cannot be resolved", async () => {
    tenantOf = async () => {
      throw new Error("no tenant");
    };

    await service().saveFeedback({
      user_id: "u1",
      conversation_id: "c1",
      query_id: "q1",
      feedback: 1,
    });

    expect(insertOf().tenant_id).toBe("");
  });

  it("replaces an earlier vote for the same query instead of duplicating it", async () => {
    db.feedback = [
      {
        uuid: "w9",
        properties: { user_id: "u1", query_id: "q1", feedback: 1, tenant_id: "t1" },
      },
      {
        uuid: "w10",
        properties: { user_id: "u1", query_id: "q2", feedback: 1, tenant_id: "t1" },
      },
    ];

    await service().saveFeedback({
      user_id: "u1",
      conversation_id: "c1",
      query_id: "q1",
      feedback: 2,
      tenant_id: "t1",
    });

    expect(recorder.deletes).toEqual(["w9"]);
    expect(recorder.inserts).toHaveLength(1);
    expect(insertOf().feedback).toBe(2);
  });

  it("writes the vote even when the duplicate lookup fails", async () => {
    failNextFeedbackQuery = true;

    await service().saveFeedback({
      user_id: "u1",
      conversation_id: "c1",
      query_id: "q1",
      feedback: 2,
      tenant_id: "t1",
    });

    expect(recorder.inserts).toHaveLength(1);
  });
});

describe("deleteFeedback", () => {
  it("deletes the matching vote and leaves the others", async () => {
    db.feedback = [
      { uuid: "w9", properties: { user_id: "u1", query_id: "q1" } },
      { uuid: "w10", properties: { user_id: "u1", query_id: "q2" } },
    ];

    await service().deleteFeedback({ user_id: "u1", conversation_id: "c1", query_id: "q1" });

    expect(recorder.deletes).toEqual(["w9"]);
  });

  it("does nothing when there is no vote to delete", async () => {
    await service().deleteFeedback({ user_id: "u1", conversation_id: "c1", query_id: "q1" });

    expect(recorder.deletes).toEqual([]);
  });
});

describe("getFeedbackMetadata", () => {
  it("totals the votes, splits them by value and averages each day", async () => {
    db.feedback = [
      {
        uuid: "w1",
        properties: { user_id: "u1", feedback: 2, created_at: "2024-01-01T10:00:00.000Z" },
      },
      {
        uuid: "w2",
        properties: { user_id: "u1", feedback: 1, created_at: "2024-01-01T11:00:00.000Z" },
      },
      { uuid: "w3", properties: { user_id: "u1", feedback: 0 } },
    ];

    const metadata = await service().getFeedbackMetadata("u1");

    expect(metadata.total_feedback).toBe(3);
    expect(metadata.feedback_by_value).toEqual({
      positive: 1,
      negative: 1,
      superpositive: 1,
    });
    expect(metadata.feedback_by_date["2024-01-01"]).toEqual({
      mean: 1.5,
      count: 2,
      positive: 1,
      negative: 0,
      superpositive: 1,
    });
    expect(metadata.feedback_by_date.unknown).toEqual({
      mean: 0,
      count: 1,
      positive: 0,
      negative: 1,
      superpositive: 0,
    });
    expect(at(recorder.queries).options).toMatchObject({
      limit: 10_000,
      returnProperties: ["feedback", "created_at"],
    });
  });
});

const vote = (uuid: string, properties: Record<string, unknown>): Stored => ({ uuid, properties });

describe("feedbackForConversation", () => {
  it("answers with the ratings this reader cast on this conversation", async () => {
    db.feedback = [
      vote("w1", { user_id: "u1", conversation_id: "c1", query_id: "q1", feedback: 1 }),
      vote("w2", { user_id: "u1", conversation_id: "c1", query_id: "q2", feedback: 0 }),
    ];

    expect(await service().feedbackForConversation("u1", "c1")).toEqual({ q1: 1, q2: 0 });
  });

  it("keeps a negative rating at zero rather than dropping it", async () => {
    // Zero is a rating ("disliked"), not the absence of one: a chat that cannot
    // tell the two apart shows no rating on an answer the reader disliked.
    db.feedback = [
      vote("w1", { user_id: "u1", conversation_id: "c1", query_id: "q1", feedback: 0 }),
    ];

    expect(await service().feedbackForConversation("u1", "c1")).toEqual({ q1: 0 });
  });

  it("leaves out the votes of another reader and of another conversation", async () => {
    db.feedback = [
      vote("w1", { user_id: "u1", conversation_id: "c1", query_id: "q1", feedback: 1 }),
      vote("w2", { user_id: "u2", conversation_id: "c1", query_id: "q2", feedback: 2 }),
      vote("w3", { user_id: "u1", conversation_id: "other", query_id: "q3", feedback: 2 }),
    ];

    expect(await service().feedbackForConversation("u1", "c1")).toEqual({ q1: 1 });
  });

  it("answers with nothing when the reader rated nothing here", async () => {
    expect(await service().feedbackForConversation("u1", "c1")).toEqual({});
  });
});

const transcript: Turn[] = [
  { query_id: "q1", role: "user", content: "What is 2+2?", timestamp: "2024-01-01T10:00:00.000Z" },
  {
    query_id: "q1",
    role: "assistant",
    content: "Four.",
    timestamp: "2024-01-01T10:00:04.000Z",
    duration_ms: 3200,
    base_model: "base-x",
    complex_model: "cx-y",
    tool: "search",
    reasoning: "trivial",
    collections: ["Docs"],
  },
  {
    query_id: "q2",
    role: "user",
    content: "Later question",
    timestamp: "2024-01-02T10:00:00.000Z",
  },
];

describe("listFeedback", () => {
  it("renders a vote with the exchange it was cast on", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q1",
        feedback: 1,
        created_at: "2024-01-01T10:00:05.000Z",
      }),
    ];
    loadTreeImpl = async () => transcript;

    const page = await service().listFeedback();

    expect(page.total).toBe(1);
    expect(page.properties).toEqual({
      user_prompt: "Prompt",
      feedback_date: "Date",
      time_taken_seconds: "Time",
      feedback: "Feedback",
      user_id: "User",
      query_id: "Query",
    });
    const item = page.items[0];
    expect(defined(item).user_prompt).toBe("What is 2+2?");
    expect(defined(item).assistant_response).toBe("Four.");
    // Duration is read from the turn, rounded to one decimal of a second.
    expect(defined(item).time_taken_seconds).toBe(3.2);
    expect(defined(item).route).toEqual(["search"]);
    expect(defined(item).reasoning).toBe("trivial");
    expect(defined(item).collections).toEqual(["Docs"]);
    expect(defined(item).base_lm_used).toBe("base-x");
    expect(defined(item).complex_lm_used).toBe("cx-y");
    // The history stops at the rated answer, so the later exchange is excluded.
    expect(defined(item).conversation_history).toEqual([
      { role: "user", content: "What is 2+2?" },
      { role: "assistant", content: "Four." },
    ]);
  });

  it("falls back to the turn timestamps when there is no recorded duration", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q1",
        feedback: 1,
      }),
    ];
    loadTreeImpl = async () => [
      { query_id: "q1", role: "user", content: "q", timestamp: "2024-01-01T10:00:00.000Z" },
      { query_id: "q1", role: "assistant", content: "a", timestamp: "2024-01-01T10:00:03.200Z" },
    ];

    const page = await service().listFeedback();

    expect(at(defined(page).items).time_taken_seconds).toBe(3);
  });

  it("recovers the transcript by conversation id when the voter does not own it", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "guest",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q1",
        feedback: 1,
      }),
    ];
    loadTreeImpl = async () => [];
    db.conversation = [
      { uuid: "w-conv", properties: { uuid: "c1", tree_data: JSON.stringify(transcript) } },
    ];

    const page = await service().listFeedback();

    expect(at(defined(page).items).user_prompt).toBe("What is 2+2?");
    expect(at(defined(page).items).assistant_response).toBe("Four.");
  });

  it("scopes the list to a tenant and repairs legacy rows it resolves", async () => {
    db.feedback = [
      vote("w1", { user_id: "u1", conversation_id: "c1", query_id: "q1", feedback: 1 }),
      vote("w2", {
        user_id: "u2",
        tenant_id: "t2",
        conversation_id: "c2",
        query_id: "q2",
        feedback: 1,
      }),
    ];
    tenantOf = async (userId) => (userId === "u1" ? "t1" : "t2");

    const page = await service().listFeedback({ tenant_id: "t1" });

    expect(page.total).toBe(1);
    expect(at(defined(page).items).user_id).toBe("u1");
    // The legacy row was patched in the background, by object id.
    expect(recorder.updates).toEqual([{ id: "w1", properties: { tenant_id: "t1" } }]);
  });

  it("treats an empty tenant scope as matching nothing", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q1",
        feedback: 1,
      }),
    ];

    expect((await service().listFeedback({ tenant_id: "" })).total).toBe(0);
    expect((await service().listFeedback({ tenant_id: null })).total).toBe(1);
  });

  it("filters by vote value and sorts by date or by time taken", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q1",
        feedback: 2,
        created_at: "2024-01-01T00:00:00.000Z",
      }),
      vote("w2", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q2",
        feedback: 1,
        created_at: "2024-01-03T00:00:00.000Z",
      }),
      vote("w3", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q3",
        feedback: 0,
        created_at: "2024-01-02T00:00:00.000Z",
      }),
    ];
    loadTreeImpl = async (_user, conversationId) =>
      conversationId === "c1"
        ? [
            { query_id: "q1", role: "user", content: "a", timestamp: "2024-01-01T00:00:00.000Z" },
            {
              query_id: "q1",
              role: "assistant",
              content: "b",
              timestamp: "2024-01-01T00:00:09.000Z",
            },
            { query_id: "q2", role: "user", content: "a", timestamp: "2024-01-01T00:00:00.000Z" },
            {
              query_id: "q2",
              role: "assistant",
              content: "b",
              timestamp: "2024-01-01T00:00:01.000Z",
            },
            { query_id: "q3", role: "user", content: "a", timestamp: "2024-01-01T00:00:00.000Z" },
            {
              query_id: "q3",
              role: "assistant",
              content: "b",
              timestamp: "2024-01-01T00:00:05.000Z",
            },
          ]
        : [];

    expect(
      (await service().listFeedback({ filter: "very_positive" })).items.map((i) => i._uuid),
    ).toEqual(["w1"]);
    expect(
      (await service().listFeedback({ filter: "positive" })).items.map((i) => i._uuid),
    ).toEqual(["w2"]);
    expect(
      (await service().listFeedback({ filter: "negative" })).items.map((i) => i._uuid),
    ).toEqual(["w3"]);

    // Default: newest first.
    expect((await service().listFeedback()).items.map((i) => i._uuid)).toEqual(["w2", "w3", "w1"]);
    expect((await service().listFeedback({ ascending: true })).items.map((i) => i._uuid)).toEqual([
      "w1",
      "w3",
      "w2",
    ]);
    // Slowest first.
    expect(
      (await service().listFeedback({ sort_on: "time_taken_seconds" })).items.map((i) => i._uuid),
    ).toEqual(["w1", "w3", "w2"]);
  });

  it("pages the sorted list but reports the full total", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q1",
        feedback: 1,
        created_at: "2024-01-01T00:00:00.000Z",
      }),
      vote("w2", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q2",
        feedback: 1,
        created_at: "2024-01-02T00:00:00.000Z",
      }),
      vote("w3", {
        user_id: "u1",
        tenant_id: "t1",
        conversation_id: "c1",
        query_id: "q3",
        feedback: 1,
        created_at: "2024-01-03T00:00:00.000Z",
      }),
    ];

    const page = await service().listFeedback({ page_size: 1, page_number: 2 });

    expect(page.items.map((i) => i._uuid)).toEqual(["w2"]);
    expect(page.total).toBe(3);
    expect((await service().listFeedback({ page_size: 0 })).items).toHaveLength(1);
  });
});

describe("getFeedbackMetadataByTenant", () => {
  it("totals the tenant's votes, split by value and by day", async () => {
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        tenant_id: "t1",
        feedback: 2,
        created_at: "2024-01-01T10:00:00.000Z",
      }),
      vote("w2", {
        user_id: "u1",
        tenant_id: "t1",
        feedback: 0,
        created_at: "2024-01-01T11:00:00.000Z",
      }),
      vote("w3", {
        user_id: "u2",
        tenant_id: "t2",
        feedback: 1,
        created_at: "2024-01-01T12:00:00.000Z",
      }),
    ];

    const metadata = await service().getFeedbackMetadataByTenant("t1");

    expect(metadata.total_feedback).toBe(2);
    expect(metadata.feedback_by_value).toEqual({ positive: 0, negative: 1, superpositive: 1 });
    expect(metadata.feedback_by_date["2024-01-01"]).toEqual({
      mean: 1,
      count: 2,
      positive: 0,
      negative: 1,
      superpositive: 1,
    });
  });

  it("counts legacy votes without a tenant by resolving the voter, like the list", async () => {
    // The board and its chart must agree: a row the list shows for this tenant
    // (legacy, tenant resolved from the voter) is a vote the summary counts.
    db.feedback = [
      vote("w1", {
        user_id: "u1",
        feedback: 1,
        created_at: "2024-01-01T10:00:00.000Z",
      }),
      vote("w2", {
        user_id: "u2",
        tenant_id: "t2",
        feedback: 2,
        created_at: "2024-01-01T11:00:00.000Z",
      }),
    ];
    tenantOf = async (userId) => (userId === "u1" ? "t1" : "t2");

    const metadata = await service().getFeedbackMetadataByTenant("t1");

    expect(metadata.total_feedback).toBe(1);
    expect(metadata.feedback_by_value).toEqual({ positive: 1, negative: 0, superpositive: 0 });
    // The same background repair the list performs, by object id.
    expect(recorder.updates).toEqual([{ id: "w1", properties: { tenant_id: "t1" } }]);
  });

  it("agrees with the list's total for the same tenant scope", async () => {
    db.feedback = [
      vote("w1", { user_id: "u1", feedback: 1, created_at: "2024-01-01T10:00:00.000Z" }),
      vote("w2", { user_id: "u1", feedback: 0, created_at: "2024-01-02T10:00:00.000Z" }),
      vote("w3", {
        user_id: "u2",
        tenant_id: "t2",
        feedback: 2,
        created_at: "2024-01-02T11:00:00.000Z",
      }),
    ];
    tenantOf = async (userId) => (userId === "u1" ? "t1" : "t2");

    const metadata = await service().getFeedbackMetadataByTenant("t1");
    const page = await service().listFeedback({ tenant_id: "t1" });

    expect(metadata.total_feedback).toBe(page.total);
  });

  it("leaves a voter it cannot resolve out of every tenant's summary", async () => {
    db.feedback = [
      vote("w1", { user_id: "ghost", feedback: 1, created_at: "2024-01-01T10:00:00.000Z" }),
    ];
    tenantOf = async () => {
      throw new Error("no such voter");
    };

    const metadata = await service().getFeedbackMetadataByTenant("t1");

    expect(metadata.total_feedback).toBe(0);
    expect(recorder.updates).toEqual([]);
  });
});
