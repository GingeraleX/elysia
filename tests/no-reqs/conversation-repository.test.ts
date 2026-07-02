/**
 * The conversation repository — the transcript round trip.
 *
 * These are characterisation tests for the module that owns every read and write
 * of the Conversation collection. The repository was extracted from the service
 * during the Weaviate split and no test covered it: the chat-turn tests stub
 * `saveTree` away, and the route tests stub the service away, so the layer that
 * actually talks to Weaviate had nothing pinning it.
 *
 * The repository is driven directly through its port (`v3` + `retry`), so the
 * test needs no `mock.module` and no network.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import { CONVERSATION_PAGE_SIZE, conversationPageRequest } from "@enviria/contracts";
import { ConversationRepository } from "../../src/infrastructure/weaviate/conversation-repository";
import { MemoryCollection } from "./support/memory-collection";

let store: MemoryCollection;

beforeEach(() => {
  store = new MemoryCollection();
});

function repository(): ConversationRepository {
  return new ConversationRepository(store.port());
}

function firstPage() {
  return conversationPageRequest();
}

/** One saved conversation, at the moment the test says it was last touched. */
async function seedConversation(id: string, updatedAt: string, title = id): Promise<void> {
  await store.seed({
    uuid: id,
    user_id: "user-1",
    tenant_id: "tenant-1",
    title,
    tree_data: "[]",
    last_update_time: updatedAt,
    created_at: updatedAt,
  });
}

/** `count` conversations, one minute apart, oldest first in the store. */
async function seedHistory(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `conv-${String(i).padStart(3, "0")}`;
    ids.push(id);
    await seedConversation(id, new Date(Date.UTC(2026, 10, 13, 12, i)).toISOString());
  }
  return ids;
}

describe("saveTree", () => {
  it("writes the transcript with the ownership and the timestamps", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Pricing", [
      { role: "user", content: "hi" },
    ]);

    expect(store.inserts).toHaveLength(1);
    const row = store.inserts[0];
    expect(row?.uuid).toBe("conv-1");
    expect(row?.user_id).toBe("user-1");
    expect(row?.tenant_id).toBe("tenant-1");
    expect(row?.title).toBe("Pricing");
    expect(JSON.parse(String(row?.tree_data))).toEqual([{ role: "user", content: "hi" }]);
    expect(typeof row?.created_at).toBe("string");
    expect(typeof row?.last_update_time).toBe("string");
  });

  it("replaces the row and carries created_at over", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "First", []);
    const createdAt = store.inserts[0]?.created_at;

    store.inserts = [];
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Second", []);

    expect(store.deletes).toHaveLength(1);
    expect(store.inserts[0]?.created_at).toBe(createdAt);
    expect(store.inserts[0]?.title).toBe("Second");
  });

  it("does not wipe the transcript when a title-only save arrives", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "First", [
      { role: "user", content: "hi" },
    ]);

    store.inserts = [];
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Renamed", []);

    expect(JSON.parse(String(store.inserts[0]?.tree_data))).toEqual([
      { role: "user", content: "hi" },
    ]);
    expect(store.inserts[0]?.title).toBe("Renamed");
  });
});

describe("the transcript round trip", () => {
  it("lists a saved conversation for its owner", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Pricing", []);

    const { trees, total } = await repository().getSavedTrees("user-1", "tenant-1", firstPage());

    expect(Object.keys(trees)).toEqual(["conv-1"]);
    expect(trees["conv-1"]?.title).toBe("Pricing");
    expect(total).toBe(1);
  });

  it("does not list a conversation for another user or another tenant", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Pricing", []);

    expect(await repository().getSavedTrees("user-2", "tenant-1", firstPage())).toEqual({
      trees: {},
      total: 0,
    });
    expect(await repository().getSavedTrees("user-1", "tenant-2", firstPage())).toEqual({
      trees: {},
      total: 0,
    });
  });

  it("reads the transcript back, turn by turn", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Pricing", [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);

    const turns = await repository().loadTree("user-1", "conv-1");

    expect(turns).toHaveLength(2);
    expect(turns[0]?.content).toBe("hi");
    expect(turns[1]?.content).toBe("hello");
  });

  it("reads the title and the transcript in one read", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Pricing", [
      { role: "user", content: "hi" },
    ]);

    const meta = await repository().loadConversationMeta("user-1", "conv-1");

    expect(meta.title).toBe("Pricing");
    expect(meta.rebuild).toHaveLength(1);
    expect(meta.rebuild[0]?.content).toBe("hi");
  });

  it("does not read another user's conversation", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "Pricing", [
      { role: "user", content: "hi" },
    ]);

    expect(await repository().loadTree("user-2", "conv-1")).toEqual([]);
    expect(await repository().loadConversationMeta("user-2", "conv-1")).toEqual({
      title: "",
      rebuild: [],
    });
  });
});

describe("deleteTree", () => {
  it("deletes the conversation and leaves the others alone", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "One", []);
    await repository().saveTree("conv-2", "user-1", "tenant-1", "Two", []);

    await repository().deleteTree("user-1", "conv-1");

    const { trees } = await repository().getSavedTrees("user-1", "tenant-1", firstPage());
    expect(Object.keys(trees)).toEqual(["conv-2"]);
  });
});

/**
 * Existence is asked by id alone, because the reader asking is not always the
 * reader who asked the question: a guest chats, then signs in in the same
 * browser and rates the turn. The caller has already checked the vote's tenant.
 */
describe("conversationExists", () => {
  it("answers true for a saved conversation and false for an unknown one", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "One", []);

    expect(await repository().conversationExists("conv-1")).toBe(true);
    expect(await repository().conversationExists("conv-unknown")).toBe(false);
  });

  it("answers true whoever asks, so a second identity's vote is still governed", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "One", []);

    expect(await repository().conversationExists("conv-1")).toBe(true);
    expect(await repository().loadTree("user-2", "conv-1")).toEqual([]);
  });

  it("answers false once the conversation is deleted", async () => {
    await repository().saveTree("conv-1", "user-1", "tenant-1", "One", []);

    await repository().deleteTree("user-1", "conv-1");

    expect(await repository().conversationExists("conv-1")).toBe(false);
  });
});

/**
 * The list is a page, not the whole history.
 *
 * The read used to name no limit, so Weaviate served its own default of 25 and
 * the sidebar could never show the 26th conversation: a new chat was written
 * and never listed, and a rename — which replaces the row under a new object id
 * — moved a conversation out of the page and read as a deletion. These are the
 * reads that pin the bound, the order and the count that makes "more" knowable.
 */
describe("the page of history the sidebar reads", () => {
  it("serves more conversations than the store's own default page", async () => {
    const ids = await seedHistory(CONVERSATION_PAGE_SIZE + 8);

    const { trees, total } = await repository().getSavedTrees("user-1", "tenant-1", firstPage());

    expect(Object.keys(trees)).toHaveLength(CONVERSATION_PAGE_SIZE);
    expect(total).toBe(ids.length);
  });

  it("puts the newest conversation on the first page", async () => {
    const ids = await seedHistory(CONVERSATION_PAGE_SIZE + 8);

    const { trees } = await repository().getSavedTrees("user-1", "tenant-1", firstPage());

    expect(Object.keys(trees)[0]).toBe(ids[ids.length - 1]);
  });

  it("reads the rest of the history from the next page", async () => {
    const ids = await seedHistory(CONVERSATION_PAGE_SIZE + 8);

    const first = await repository().getSavedTrees("user-1", "tenant-1", firstPage());
    const second = await repository().getSavedTrees(
      "user-1",
      "tenant-1",
      conversationPageRequest({ offset: CONVERSATION_PAGE_SIZE }),
    );

    const read = [...Object.keys(first.trees), ...Object.keys(second.trees)];
    expect(read).toHaveLength(ids.length);
    expect(new Set(read).size).toBe(ids.length);
    expect(second.total).toBe(ids.length);
  });

  it("keeps a renamed conversation on the page its timestamp belongs to", async () => {
    // The rename replaces the row, so an unordered read moved it wherever the
    // shard put the new object — off the first page, which read as a deletion.
    await seedHistory(CONVERSATION_PAGE_SIZE + 8);
    await repository().saveTree("conv-000", "user-1", "tenant-1", "Renamed", []);

    const { trees } = await repository().getSavedTrees("user-1", "tenant-1", firstPage());

    expect(Object.keys(trees)[0]).toBe("conv-000");
    expect(trees["conv-000"]?.title).toBe("Renamed");
  });

  it("counts only the caller's own history", async () => {
    await seedHistory(3);
    await store.seed({
      uuid: "other-user",
      user_id: "user-2",
      tenant_id: "tenant-1",
      title: "Not yours",
      tree_data: "[]",
      last_update_time: new Date().toISOString(),
    });

    const { total } = await repository().getSavedTrees("user-1", "tenant-1", firstPage());

    expect(total).toBe(3);
  });

  it("answers an empty page past the end of the history", async () => {
    await seedHistory(3);

    const { trees, total } = await repository().getSavedTrees(
      "user-1",
      "tenant-1",
      conversationPageRequest({ offset: 10 }),
    );

    expect(trees).toEqual({});
    expect(total).toBe(3);
  });
});
