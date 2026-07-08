import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  builtinToolDispatch,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tool-stage";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  stubRouter,
  type ServiceCalls,
} from "./support/chat-turn-harness";
import type { TurnTrace } from "../../src/domain/trace";

const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };

/**
 * A question that matches no keyword rule.
 *
 * The keyword rules run before the model is asked, so a question one of them
 * claims would never reach the router — and a test that says "the router was
 * asked again" would be asserting nothing.
 */
const QUERY = "look through the archive and tell me what it holds";

/** The error the failing tool throws. */
const FAILURE = "the database refused the connection";

let unmute: () => void = () => {};
let restoreModel: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restoreModel();
});

/**
 * A dispatch whose search always fails.
 *
 * The failure is the tool's own: the handler throws, exactly as a client that
 * cannot reach the database does. The attempts are counted so a test can say
 * how many times the walk tried.
 */
function failingSearch(message: string): { dispatch: ToolDispatch; attempts: () => number } {
  let attempts = 0;
  return {
    dispatch: {
      ...builtinToolDispatch,
      query: async () => {
        attempts += 1;
        throw new Error(message);
      },
    },
    attempts: () => attempts,
  };
}

/** A tenant with one collection, so the router is asked rather than fast-pathed. */
function tenant(): ReturnType<typeof makeService> {
  return makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
  });
}

function turn(opts: {
  query: string;
  service?: ReturnType<typeof makeService>["service"];
  toolDispatch?: ToolDispatch;
  hopBudget?: number;
}) {
  const rec = frameRecorder();
  return {
    rec,
    run: runChatTurn({
      ws: WS,
      send: rec.send,
      data: {
        user_id: "guest-fingerprint-abc",
        conversation_id: "conv-1",
        query_id: "q-1",
        query: opts.query,
        collection_names: ["Visible"],
        locale: "en",
      },
      weaviateService: opts.service ?? tenant().service,
      quotaStore: makeQuotaStore(1),
      accountStatus: noAccount,
      presetLookup: noPresets,
      // No model download in a branch test: retrieval falls back to BM25.
      embedQuery: async () => undefined,
      ...(opts.toolDispatch ? { toolDispatch: opts.toolDispatch } : {}),
      ...(opts.hopBudget === undefined ? {} : { hopBudget: opts.hopBudget }),
    }),
  };
}

/** The answer the turn streamed, as one text. */
function answerOf(rec: { frames: Record<string, unknown>[] }): string {
  return rec.frames
    .filter((frame) => frame.type === "text" && frame.stream_end !== true)
    .map(chunkText)
    .join("");
}

/** The turn the conversation was filed with: its trace. */
function persistedTrace(calls: ServiceCalls): TurnTrace | undefined {
  const saved = calls.saved[calls.saved.length - 1];
  const tree = saved?.[4];
  if (!Array.isArray(tree)) return undefined;
  const last = tree[tree.length - 1];
  return (last as { trace?: TurnTrace } | undefined)?.trace;
}

describe("tool retry", () => {
  it("a failing tool does not end the turn", async () => {
    const failing = failingSearch(FAILURE);
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (_offered, hop) => ({
      // The first attempt takes the search, which fails; the retry takes the
      // path that cannot fail.
      tool: hop === 0 ? "query" : "text_response",
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({ query: QUERY, toolDispatch: failing.dispatch });
    await run;

    // The tool did fail — and the turn went on to answer.
    expect(failing.attempts()).toBeGreaterThan(0);
    expect(rec.types()).toContain("completed");
    expect(answerOf(rec).length).toBeGreaterThan(0);
  });

  it("the router sees the error", async () => {
    const failing = failingSearch(FAILURE);
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (_offered, hop) => ({
      tool: hop === 0 ? "query" : "text_response",
    }));
    restoreModel = model.restore;

    const { run } = turn({ query: QUERY, toolDispatch: failing.dispatch });
    await run;

    // The router was asked again, and the failure was in front of it when it
    // was: a router that does not know what went wrong chooses the same tool
    // again for the same reason.
    expect(model.routingPrompts).toHaveLength(2);
    expect(model.routingPrompts[1]).toContain(FAILURE);
  });

  it("the retry is bounded", async () => {
    const failing = failingSearch(FAILURE);
    const model = stubRouter(["The ", "archive ", "holds ", "records."], () => ({
      // Always the failing tool: a failure that is deterministic must not be
      // retried for ever.
      tool: "query",
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({ query: QUERY, toolDispatch: failing.dispatch });
    await run;

    // The tool ran once and was tried once more — and no more than that.
    expect(failing.attempts()).toBe(2);
    expect(model.hops).toHaveLength(2);

    // And the turn still answered: giving up is not the same as dying.
    expect(rec.types()).toContain("completed");
  });

  it("the answer says what failed", async () => {
    const failing = failingSearch(FAILURE);
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (_offered, hop) => ({
      tool: hop === 0 ? "query" : "text_response",
    }));
    restoreModel = model.restore;

    const { rec, run } = turn({ query: QUERY, toolDispatch: failing.dispatch });
    await run;

    // The answer does not pretend nothing happened: it names the failure.
    const answer = answerOf(rec);
    expect(answer).toContain("failed");
    expect(answer).toContain(FAILURE);
  });

  it("the trace records the failure", async () => {
    const failing = failingSearch(FAILURE);
    const { service, calls } = tenant();
    const model = stubRouter(["The ", "archive ", "holds ", "records."], (_offered, hop) => ({
      tool: hop === 0 ? "query" : "text_response",
    }));
    restoreModel = model.restore;

    const { run } = turn({ query: QUERY, service, toolDispatch: failing.dispatch });
    await run;

    // The trace says which tool failed and why — and that the turn went on to
    // work, so the reader can tell a recovered failure from a fatal one.
    expect(persistedTrace(calls)?.tool_failures).toEqual([
      { tool: "query", error: FAILURE, recovered: true },
    ]);
  });
});
