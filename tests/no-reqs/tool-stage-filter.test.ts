/**
 * The filter a tool applied is recorded in the turn's trace.
 *
 * A reader of a saved conversation asks two things about a turn that filtered:
 * what came back, and what was asked for. The trace answers the first from the
 * retrieval step and the second from the filter the step carries — so the two
 * are read side by side, and a filter that was dropped leaves the reader with
 * results and no idea what produced them.
 *
 * The tool stage is the seam. A handler reports the filter it applied and the
 * stage records it on the step it already records, which is why the two can
 * never drift apart: a step with results and no filter is a step whose filter
 * was lost on the way.
 *
 * The tool is injected, because the filter a tool applies is written by the
 * query shape (R8) and not by the stage: the stage's business is to carry the
 * filter, not to invent one.
 */
import { describe, expect, it } from "bun:test";
import {
  builtinToolDispatch,
  runToolStage,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tool-stage";
import type { AgentDecision } from "../../src/application/agents/agent-decision";
import type { TraceRecorder, TraceStep } from "../../src/domain/trace";
import { appliedFilter } from "../../src/domain/retrieval/filter-display";
import { getMessages } from "../../src/domain/locales";
import { makeService } from "./support/chat-turn-harness";

const DECISION: AgentDecision = {
  tool: "query",
  reasoning: "",
  fallback: false,
};

const ENDPOINT = { url: "", apiKey: "test-key", model: "test-model", provider: "local" };

/** A recorder that keeps the steps it was given, so the test can read them. */
function fakeRecorder(): { recorder: TraceRecorder; steps: TraceStep[] } {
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

/** Run the tool stage with one injected tool, and return what it recorded. */
async function stageWith(tool: ToolDispatch["query"]) {
  const dispatch: ToolDispatch = { ...builtinToolDispatch, query: tool };
  const { recorder, steps } = fakeRecorder();
  const { service } = makeService();

  const result = await runToolStage({
    service,
    decision: DECISION,
    emit: () => {},
    sendThinking: () => {},
    userId: "guest-fp",
    conversationId: "c",
    queryId: "q",
    query: "orders over 500",
    searchQuery: "orders over 500",
    collectionNames: ["Docs"],
    locale: "en",
    messages: getMessages("en"),
    agentPersona: {},
    complexEndpoint: ENDPOINT,
    baseEndpoint: ENDPOINT,
    settings: {},
    toolDispatch: dispatch,
    recorder,
  });

  return { result, steps };
}

describe("the filter in the recorded step", () => {
  it("records the filter the tool applied", async () => {
    const filter = appliedFilter([
      { kind: "integer", propertyName: "amount", operator: ">", value: 500 },
    ]);
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "looked for the orders",
      filter: filter ?? undefined,
    }));

    const retrieve = steps.find((step) => step.kind === "retrieve");
    expect(retrieve?.filter?.text).toBe("Filter.by_property('amount').greater_than(500)");
    expect(retrieve?.filter?.clauses).toEqual([{ operator: ">", property: "amount", value: 500 }]);
  });

  it("records no filter for a tool that applied none", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "looked for the orders",
    }));

    const retrieve = steps.find((step) => step.kind === "retrieve");
    // Absent, not empty: a reader learns that the turn searched without a
    // filter from the step's own kind, not from a missing field.
    expect(retrieve && "filter" in retrieve).toBe(false);
  });

  it("records the filter on the same step that carries what came back", async () => {
    const filter = appliedFilter([
      { kind: "text", propertyName: "name", operator: "=", value: "Acme" },
    ]);
    const { steps } = await stageWith(async () => ({
      envRecords: [{ content: "A record", collection: "Docs" }],
      webResults: [],
      webSearchError: "",
      toolMessage: "found a record",
      filter: filter ?? undefined,
    }));

    const retrieve = steps.find((step) => step.kind === "retrieve");
    expect(retrieve?.retrieved?.count).toBe(1);
    expect(retrieve?.filter?.text).toBe("Filter.by_property('name').equal('Acme')");
  });
});
