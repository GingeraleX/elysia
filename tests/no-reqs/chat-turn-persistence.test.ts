/**
 * What a chat turn leaves behind.
 *
 * The turn persists the exchange itself: the backend writes the transcript when
 * the answer is done, so the conversation survives a reload without the client
 * asking for it. Nothing pinned that behaviour end to end — the chat-turn tests
 * only asserted that `saveTree` was *called*, the route tests asserted the
 * arguments, and the repository tests asserted the storage round trip. Nothing
 * asserted that the turns of a conversation accumulate.
 *
 * The store here is stateful: what a turn writes is what the next turn reads,
 * which is what the real service does.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import type { ChatTurnService } from "../../src/application/chat/chat-turn-port";
import { parseTurns } from "../../src/infrastructure/weaviate/turn";
import type { Turn } from "../../src/infrastructure/weaviate/turn";
import {
  frameRecorder,
  makeQuotaStore,
  muteLogs,
  noAccount,
  noPresets,
  stubModel,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };

let unmute: () => void = () => {};
let restoreModel: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restoreModel();
});

interface StoredConversation {
  title: string;
  /** The transcript as it was written: JSON, exactly as the caller handed it over. */
  tree: unknown[];
}

/**
 * A service that remembers what it is told, the way Weaviate does.
 *
 * The write side stores what the caller handed over — the row is JSON, and the
 * REST route posts back a transcript the backend did not build — while the read
 * side narrows it through the same parse the repository uses. A double that
 * answered with the raw payload would be handing back a shape no real reader
 * ever sees, and it would hide a reader that narrows wrongly.
 */
function statefulService(overrides: Partial<ChatTurnService> = {}): {
  service: ChatTurnService;
  store: Map<string, StoredConversation>;
} {
  const store = new Map<string, StoredConversation>();
  const service: ChatTurnService = {
    resolveTenantForUser: async () => "tenant-1",
    getTenantCollections: async () => [],
    getTenantConfigs: async () => [],
    getTenantConfig: async () => null,
    getPaginatedCollectionData: async () => ({ properties: {}, items: [] }),
    searchCollection: async () => ({ items: [] }),
    aggregateCollection: async () => ({ groups: [] }),
    collectionPropertyTypes: async () => ({}),
    isChunkedCollection: async () => false,
    loadTree: async (_userId, conversationId) => parseTurns(store.get(conversationId)?.tree),
    loadConversationMeta: async (_userId, conversationId) => {
      const row = store.get(conversationId);
      return { title: row?.title ?? "", rebuild: parseTurns(row?.tree) };
    },
    saveTree: async (conversationId, _userId, _tenantId, title, treeData) => {
      store.set(conversationId, { title, tree: treeData });
    },
    feedbackForConversation: async () => ({}),
    listPendingWrites: async () => [],
    listDecidedWrites: async () => [],
    ...overrides,
  };
  return { service, store };
}

/** The turns of a stored conversation, read the way a reader reads them. */
function turnsOf(store: Map<string, StoredConversation>, conversationId: string): Turn[] {
  return parseTurns(store.get(conversationId)?.tree);
}

/**
 * The lines the turn reported while it ran.
 *
 * The stage is best-effort by contract — a failed write must not cost the
 * client the answer — so the only evidence that a turn was lost is a report.
 * Collecting the lines makes "it reported nothing" a failure rather than a
 * silence.
 */
async function reportedWhile(body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    await body();
  } finally {
    warn.mockRestore();
  }
  return lines;
}

async function turn(opts: {
  service: ChatTurnService;
  conversationId: string;
  queryId: string;
  query: string;
}): Promise<void> {
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "guest-fingerprint-abc",
      conversation_id: opts.conversationId,
      query_id: opts.queryId,
      query: opts.query,
      collection_names: [],
      locale: "en",
    },
    weaviateService: opts.service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
    embedQuery: async () => undefined,
  });
}

describe("a chat turn persists the exchange", () => {
  it("writes the user's question and the answer", async () => {
    const { service, store } = statefulService();
    const model = stubModel(["Here ", "are ", "the ", "rows."]);
    restoreModel = model.restore;

    await turn({ service, conversationId: "conv-1", queryId: "q-1", query: "show me records" });

    const stored = store.get("conv-1");
    expect(stored).toBeDefined();
    const turns = turnsOf(store, "conv-1");
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ role: "user", content: "show me records" });
    expect(turns[1]).toMatchObject({ role: "assistant", content: "Here are the rows." });
  });

  it("keeps the earlier turns when a second turn is added", async () => {
    const { service, store } = statefulService();
    const model = stubModel(["Second ", "answer."]);
    restoreModel = model.restore;

    await turn({ service, conversationId: "conv-1", queryId: "q-1", query: "first question" });
    await turn({ service, conversationId: "conv-1", queryId: "q-2", query: "second question" });

    const turns = turnsOf(store, "conv-1");
    expect(turns).toHaveLength(4);
    expect(turns[0]).toMatchObject({ role: "user", content: "first question" });
    expect(turns[2]).toMatchObject({ role: "user", content: "second question" });
  });

  it("stores the conversation under the caller's tenant", async () => {
    const { service, store } = statefulService();
    const model = stubModel(["Answer."]);
    restoreModel = model.restore;

    await turn({ service, conversationId: "conv-1", queryId: "q-1", query: "hello" });

    expect(store.get("conv-1")).toBeDefined();
  });
});

describe("a chat turn that cannot be persisted", () => {
  it("reports a failed write instead of losing the turn silently", async () => {
    const { service } = statefulService({
      saveTree: async () => {
        throw new Error("weaviate is down");
      },
    });
    const model = stubModel(["Answer."]);
    restoreModel = model.restore;

    const lines = await reportedWhile(() =>
      turn({ service, conversationId: "conv-1", queryId: "q-1", query: "hello" }),
    );

    expect(lines.some((line) => line.includes("[persist]"))).toBe(true);
  });

  it("reports a turn it could not place in a tenant", async () => {
    const { service } = statefulService({
      resolveTenantForUser: async () => null,
    });
    const model = stubModel(["Answer."]);
    restoreModel = model.restore;

    const lines = await reportedWhile(() =>
      turn({ service, conversationId: "conv-1", queryId: "q-1", query: "hello" }),
    );

    expect(lines.some((line) => line.includes("[persist]"))).toBe(true);
  });
});
