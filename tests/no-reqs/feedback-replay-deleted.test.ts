import { describe, expect, it } from "bun:test";
import { replayTurn } from "../../src/application/feedback/replay";
import type { TurnRequest } from "../../src/application/chat/chat-turn-port";
import type { StoredVote } from "../../src/infrastructure/weaviate/feedback";

/**
 * A re-run cannot resurrect a deleted conversation.
 *
 * The cascade removes the votes, so normally the vote is simply not there. But
 * a vote can outlive it: a conversation may be rated from a second identity — a
 * guest asks, then signs in in the same browser and votes — so the vote is filed
 * under a reader the delete did not name. The history on that row is the whole
 * answer, and the re-run reads it back.
 *
 * So the re-run checks that the conversation still exists before it runs
 * anything. The check is by conversation id, not by reader, for exactly that
 * second-identity case; the vote's tenant has already been checked by then.
 */

const USER = "user-1";
const CONVERSATION = "conv-1";
const QUERY_ID = "q-1";
const TENANT = "tenant-1";

function vote(overrides: Partial<StoredVote> = {}): StoredVote {
  return {
    feedback: 0,
    tenant_id: TENANT,
    history: {
      query: "elenca i pacchetti di enviria",
      answer: "Solo, Team e Large",
      collections: [],
    },
    ...overrides,
  };
}

function harness(stored: StoredVote | null, exists: boolean) {
  const ran: TurnRequest[] = [];
  const asked: string[] = [];
  const outcome = replayTurn({
    userId: USER,
    conversationId: CONVERSATION,
    queryId: QUERY_ID,
    tenantId: TENANT,
    locale: "it",
    votes: { loadFeedback: async () => stored },
    conversations: {
      conversationExists: async (conversationId) => {
        asked.push(conversationId);
        return exists;
      },
    },
    runTurn: async (request) => {
      ran.push(request);
      return { completed: true, answer: "the re-run answer" };
    },
  });
  return { outcome, ran, asked };
}

describe("replayTurn on a deleted conversation", () => {
  it("refuses, and runs nothing", async () => {
    const { outcome, ran } = harness(vote(), false);
    expect(await outcome).toEqual({ ok: false, reason: "conversation-gone" });
    expect(ran).toEqual([]);
  });

  it("asks about the conversation the vote was cast on", async () => {
    const { outcome, asked } = harness(vote(), false);
    await outcome;
    expect(asked).toEqual([CONVERSATION]);
  });

  it("refuses even when the vote kept a full history", async () => {
    const { outcome, ran } = harness(vote({ feedback: 2 }), false);
    expect(await outcome).toEqual({ ok: false, reason: "conversation-gone" });
    expect(ran).toEqual([]);
  });
});

describe("replayTurn on a conversation that is still there", () => {
  it("re-runs the turn as a second turn", async () => {
    const { outcome, ran } = harness(vote(), true);
    const result = await outcome;

    expect(result.ok).toBe(true);
    expect(ran).toHaveLength(1);
    expect(ran[0]?.query).toBe("elenca i pacchetti di enviria");
    expect(ran[0]?.queryId).not.toBe(QUERY_ID);
    expect(ran[0]?.replay.previous_answer).toBe("Solo, Team e Large");
  });
});

describe("the refusals keep their order", () => {
  it("reports a vote that was never cast as not-found", async () => {
    const { outcome, asked } = harness(null, false);
    expect(await outcome).toEqual({ ok: false, reason: "not-found" });
    expect(asked).toEqual([]);
  });

  it("reports another tenant's vote as forbidden, not as gone", async () => {
    const { outcome, asked } = harness(vote({ tenant_id: "tenant-2" }), false);
    expect(await outcome).toEqual({ ok: false, reason: "forbidden" });
    expect(asked).toEqual([]);
  });

  it("reports a vote with no history as no-history", async () => {
    const { outcome } = harness(vote({ history: null }), true);
    expect(await outcome).toEqual({ ok: false, reason: "no-history" });
  });
});
