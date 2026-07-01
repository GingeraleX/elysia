/**
 * Feedback re-runs the tree.
 *
 * A rating is kept with the turn it was cast on — the question, the answer, the
 * trace — so that the turn can be run again with the rating applied. The re-run
 * is a **second turn**: the answer a reader already saw is not rewritten, and
 * the two are told apart in the trace.
 *
 * The rules worth stating up front, because each is easy to break:
 *   - a vote keeps the history of the turn it was cast on;
 *   - a re-run runs the pipeline again and answers again;
 *   - the answer the reader saw is still there, untouched, after the re-run;
 *   - a vote belongs to a tenant, and another tenant cannot re-run it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { FeedbackHistory } from "@enviria/contracts";
import { recordFeedback } from "../../src/application/feedback/record";
import { replayTurn } from "../../src/application/feedback/replay";
import { chatTurnRunner } from "../../src/application/feedback/turn-runner";
import type { Turn } from "../../src/infrastructure/weaviate/turn";
import {
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  savedTree,
  stubAnswers,
  type ServiceCalls,
} from "./support/chat-turn-harness";

/** A question that matches no keyword rule, so the router is asked. */
const QUERY = "look through the archive and tell me what it holds";

/** The answer of the first turn. */
const FIRST_ANSWER = "The archive holds the records.";
/** The answer of the re-run. */
const SECOND_ANSWER = "The archive holds more than that.";

const USER = "guest-fingerprint-abc";
const CONVERSATION = "conv-1";
const QUERY_ID = "q-1";
const TENANT = "tenant-1";

let unmute: () => void = () => {};
let restoreModel: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restoreModel();
});

/** A tenant with one collection, so the router is asked rather than fast-pathed. */
function tenant(): ReturnType<typeof makeService> {
  return makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
  });
}

/** The transcript the conversation was filed with. */
function turns(calls: ServiceCalls): Turn[] {
  return savedTree<Turn>(calls);
}

/** One stored vote, in the shape the store keeps. */
interface VoteRecord {
  user_id: string;
  conversation_id: string;
  query_id: string;
  feedback: number;
  tenant_id: string;
  history: FeedbackHistory | null;
}

/** The votes of the test, in memory. */
function voteStore(): {
  votes: VoteRecord[];
  writer: { saveFeedback: (vote: VoteRecord) => Promise<void> };
  reader: {
    loadFeedback: (params: {
      user_id: string;
      conversation_id: string;
      query_id: string;
    }) => Promise<VoteRecord | null>;
  };
} {
  const votes: VoteRecord[] = [];
  return {
    votes,
    writer: {
      saveFeedback: async (vote: VoteRecord) => {
        votes.push(vote);
      },
    },
    reader: {
      loadFeedback: async (params) =>
        votes.find(
          (vote) =>
            vote.user_id === params.user_id &&
            vote.conversation_id === params.conversation_id &&
            vote.query_id === params.query_id,
        ) ?? null,
    },
  };
}

/** The runner the test drives: the same one the route uses. */
function runner(service: ReturnType<typeof makeService>["service"]) {
  return chatTurnRunner({
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
    // No model download in a branch test: retrieval falls back to BM25.
    embedQuery: async () => undefined,
  });
}

/** Run one turn and answer with it. */
async function ask(
  service: ReturnType<typeof makeService>["service"],
  queryId: string,
): Promise<string> {
  const outcome = await runner(service)({
    userId: USER,
    conversationId: CONVERSATION,
    queryId,
    query: QUERY,
    collections: ["Visible"],
    locale: "en",
    replay: { query_id: QUERY_ID, feedback: 0 },
  });
  return outcome.answer ?? "";
}

/** Rate the turn, keeping the history with the rating. */
async function rate(
  store: ReturnType<typeof voteStore>,
  tree: Turn[],
  feedback: number,
): Promise<void> {
  await recordFeedback({
    userId: USER,
    conversationId: CONVERSATION,
    queryId: QUERY_ID,
    feedback,
    tenantId: TENANT,
    transcript: { loadTree: async () => tree },
    votes: store.writer,
  });
}

/**
 * Re-run the rated turn.
 *
 * The conversation exists because the first turn filed it: an empty transcript
 * is a conversation that is no longer there, which is what the re-run checks
 * before it reads any history back.
 */
function rerun(
  store: ReturnType<typeof voteStore>,
  service: ReturnType<typeof makeService>["service"],
  calls: ServiceCalls,
  tenantId: string = TENANT,
) {
  return replayTurn({
    userId: USER,
    conversationId: CONVERSATION,
    queryId: QUERY_ID,
    tenantId,
    locale: "en",
    votes: store.reader,
    conversations: { conversationExists: async () => turns(calls).length > 0 },
    runTurn: runner(service),
  });
}

describe("feedback re-run", () => {
  it("the feedback stores the turn's history", async () => {
    const { service, calls } = tenant();
    const model = stubAnswers([FIRST_ANSWER]);
    restoreModel = model.restore;

    const answer = await ask(service, QUERY_ID);
    expect(answer).toBe(FIRST_ANSWER);

    const store = voteStore();
    await rate(store, turns(calls), 0);

    const stored = store.votes[0];
    expect(stored?.feedback).toBe(0);
    // The rating is kept with the turn: the question, the answer and the trace
    // are what an evaluation compares and what a replay needs.
    expect(stored?.history?.query).toBe(QUERY);
    expect(stored?.history?.answer).toBe(FIRST_ANSWER);
    expect(stored?.history?.trace?.steps.length).toBeGreaterThan(0);
  });

  it("a re-run produces a second answer", async () => {
    const { service, calls } = tenant();
    const model = stubAnswers([FIRST_ANSWER, SECOND_ANSWER]);
    restoreModel = model.restore;

    await ask(service, QUERY_ID);
    const store = voteStore();
    await rate(store, turns(calls), 0);

    const result = await rerun(store, service, calls);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.answer).toBe(SECOND_ANSWER);
    // The pipeline ran again: the model was asked for a second answer.
    expect(model.answered()).toBe(2);
  });

  it("the original answer is unchanged", async () => {
    const { service, calls } = tenant();
    const model = stubAnswers([FIRST_ANSWER, SECOND_ANSWER]);
    restoreModel = model.restore;

    await ask(service, QUERY_ID);
    const store = voteStore();
    await rate(store, turns(calls), 0);

    await rerun(store, service, calls);

    // The transcript holds both answers: the one the reader saw, untouched,
    // and the one the re-run produced.
    const answers = turns(calls)
      .filter((turn) => turn.role === "assistant")
      .map((turn) => turn.content);
    expect(answers).toEqual([FIRST_ANSWER, SECOND_ANSWER]);
  });

  it("the re-run is filed as a second turn", async () => {
    const { service, calls } = tenant();
    const model = stubAnswers([FIRST_ANSWER, SECOND_ANSWER]);
    restoreModel = model.restore;

    await ask(service, QUERY_ID);
    const store = voteStore();
    await rate(store, turns(calls), 0);

    const result = await rerun(store, service, calls);

    expect(result.ok).toBe(true);
    // A second turn has its own id. Two turns that shared one could not be told
    // apart in the transcript, and the reader would read the re-run as the
    // first answer rewritten rather than a second answer beside it.
    if (!result.ok) return;
    expect(result.queryId).not.toBe(QUERY_ID);
    const questions = turns(calls)
      .filter((turn) => turn.role === "user")
      .map((turn) => turn.query_id);
    expect(questions).toEqual([QUERY_ID, result.queryId]);
  });

  it("the trace marks the re-run", async () => {
    const { service, calls } = tenant();
    const model = stubAnswers([FIRST_ANSWER, SECOND_ANSWER]);
    restoreModel = model.restore;

    await ask(service, QUERY_ID);
    const store = voteStore();
    await rate(store, turns(calls), 0);

    await rerun(store, service, calls);

    // The two runs are told apart in the trace: which turn this is, and with
    // what rating.
    const tree = turns(calls);
    const last = tree[tree.length - 1] as { trace?: { rerun_of?: unknown } } | undefined;
    expect(last?.trace?.rerun_of).toEqual({ query_id: QUERY_ID, feedback: 0 });
  });

  it("another tenant's turn cannot be re-run", async () => {
    const { service, calls } = tenant();
    const model = stubAnswers([FIRST_ANSWER, SECOND_ANSWER]);
    restoreModel = model.restore;

    await ask(service, QUERY_ID);
    const store = voteStore();
    await rate(store, turns(calls), 0);

    // Another tenant's scope: the vote belongs to TENANT, not to this one.
    const result = await rerun(store, service, calls, "tenant-2");

    expect(result.ok).toBe(false);
    // And nothing ran: a refused re-run must not spend a turn.
    expect(model.answered()).toBe(1);
  });
});
