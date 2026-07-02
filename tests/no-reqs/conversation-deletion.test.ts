import { beforeEach, describe, expect, it } from "bun:test";
import { deleteConversation } from "../../src/application/conversation/conversation-deletion";
import { FeedbackStore } from "../../src/infrastructure/weaviate/feedback";
import { MemoryCollection } from "./support/memory-collection";

/**
 * Gone means gone.
 *
 * Deleting a conversation removed the transcript and the in-process audit
 * buffer, and left the votes. A vote keeps the turn's history — the question,
 * the answer, the collections — as JSON on the row, and the re-run reads it
 * back. So a deleted conversation could still be replayed, and its answer read
 * out again, by anyone holding the vote's key.
 *
 * Two things are pinned here: the cascade clears every store that holds a piece
 * of the conversation, and it clears the children before the parent so a
 * partial failure leaves nothing readable behind a live conversation.
 */

const USER = "user-1";
const OTHER_USER = "user-2";
const CONVERSATION = "conv-1";
const OTHER_CONVERSATION = "conv-2";
const TENANT = "tenant-1";

describe("deleteConversation", () => {
  it("clears the votes, then the transcript, then the audit buffer", async () => {
    const order: string[] = [];
    await deleteConversation(
      {
        deleteFeedbackForConversation: async (userId, conversationId) => {
          order.push(`votes:${userId}:${conversationId}`);
        },
        deleteTree: async (userId, conversationId) => {
          order.push(`tree:${userId}:${conversationId}`);
        },
        purgeRawAudit: (conversationId) => {
          order.push(`audit:${conversationId}`);
        },
      },
      USER,
      CONVERSATION,
    );

    expect(order).toEqual([
      `votes:${USER}:${CONVERSATION}`,
      `tree:${USER}:${CONVERSATION}`,
      `audit:${CONVERSATION}`,
    ]);
  });

  it("leaves the transcript in place when the votes could not be cleared", async () => {
    const cleared: string[] = [];
    const attempt = deleteConversation(
      {
        deleteFeedbackForConversation: async () => {
          throw new Error("weaviate unreachable");
        },
        deleteTree: async () => {
          cleared.push("tree");
        },
        purgeRawAudit: () => {
          cleared.push("audit");
        },
      },
      USER,
      CONVERSATION,
    );

    await expect(attempt).rejects.toThrow("weaviate unreachable");
    expect(cleared).toEqual([]);
  });
});

describe("FeedbackStore.deleteFeedbackForConversation", () => {
  let rows: MemoryCollection;
  let store: FeedbackStore;

  beforeEach(() => {
    rows = new MemoryCollection();
    store = new FeedbackStore({
      ...rows.port(),
      resolveTenantForUser: async () => TENANT,
      loadTree: async () => [],
      loadTreeById: async () => [],
    });
  });

  /** Rate a turn, keeping the history the re-run would read back. */
  async function rate(userId: string, conversationId: string, queryId: string): Promise<void> {
    await store.saveFeedback({
      user_id: userId,
      conversation_id: conversationId,
      query_id: queryId,
      feedback: 0,
      tenant_id: TENANT,
      history: { query: "the question", answer: "the answer that was deleted", collections: [] },
    });
  }

  function vote(userId: string, conversationId: string, queryId: string) {
    return store.loadFeedback({
      user_id: userId,
      conversation_id: conversationId,
      query_id: queryId,
    });
  }

  it("removes every vote on the conversation, with the history each kept", async () => {
    await rate(USER, CONVERSATION, "q1");
    await rate(USER, CONVERSATION, "q2");
    await rate(USER, CONVERSATION, "q3");

    await store.deleteFeedbackForConversation(USER, CONVERSATION);

    expect(await vote(USER, CONVERSATION, "q1")).toBeNull();
    expect(await vote(USER, CONVERSATION, "q2")).toBeNull();
    expect(await vote(USER, CONVERSATION, "q3")).toBeNull();
    expect(rows.deletes).toHaveLength(3);
  });

  it("leaves another conversation's votes alone", async () => {
    await rate(USER, CONVERSATION, "q1");
    await rate(USER, OTHER_CONVERSATION, "q2");

    await store.deleteFeedbackForConversation(USER, CONVERSATION);

    expect(await vote(USER, CONVERSATION, "q1")).toBeNull();
    expect((await vote(USER, OTHER_CONVERSATION, "q2"))?.history?.answer).toBe(
      "the answer that was deleted",
    );
  });

  it("leaves another reader's votes on the same conversation alone", async () => {
    await rate(USER, CONVERSATION, "q1");
    await rate(OTHER_USER, CONVERSATION, "q2");

    await store.deleteFeedbackForConversation(USER, CONVERSATION);

    expect(await vote(USER, CONVERSATION, "q1")).toBeNull();
    expect(await vote(OTHER_USER, CONVERSATION, "q2")).not.toBeNull();
  });

  it("is a no-op on a conversation nobody rated", async () => {
    await store.deleteFeedbackForConversation(USER, CONVERSATION);
    expect(rows.deletes).toEqual([]);
  });
});
