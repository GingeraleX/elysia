/**
 * The shape of a search is recorded in the turn's trace.
 *
 * A reader of a saved conversation asks how the question was asked of the
 * database: which collections, which filters, which order. The filter answers
 * half of that and the shape answers the rest, so the two belong on the same
 * step — a step with results and no shape is a step whose search the reader
 * cannot see.
 *
 * The tool stage is the seam. A handler reports the shape it ran and the stage
 * records it on the step it already records, which is why the two can never
 * drift apart.
 *
 * The tool is injected, because the shape of a search is written by the query
 * tool (R8) and not by the stage: the stage's business is to carry the shape,
 * not to invent one.
 */
import { describe, expect, it } from "bun:test";
import {
  builtinToolDispatch,
  runToolStage,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tool-stage";
import type { AgentDecision } from "../../src/application/agents/agent-decision";
import type { TraceRecorder, TraceStep } from "../../src/domain/trace";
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

/** The retrieval step of the turn, if it recorded one. */
const retrieveStep = (steps: TraceStep[]): TraceStep | undefined =>
  steps.find((step) => step.kind === "retrieve");

describe("the shape in the recorded step", () => {
  it("records the shape the tool ran", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "looked for the orders",
      shape: {
        collections: ["Orders"],
        search_type: "filterOnly",
        sort: { property: "primary_value", direction: "descending" },
        limit: 10,
      },
    }));

    expect(retrieveStep(steps)?.shape).toEqual({
      collections: ["Orders"],
      search_type: "filterOnly",
      sort: { property: "primary_value", direction: "descending" },
      limit: 10,
    });
  });

  it("records no shape for a tool that ran none", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "looked for the orders",
    }));

    // Absent, not empty: a reader learns that the turn ran no search of its own
    // from the step's own kind, not from a missing field.
    const retrieve = retrieveStep(steps);
    expect(retrieve && "shape" in retrieve).toBe(false);
  });

  it("records the shape on the same step that carries what came back", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [{ content: "A record", collection: "Docs" }],
      webResults: [],
      webSearchError: "",
      toolMessage: "found a record",
      shape: { collections: ["Orders"], search_type: "keyword", limit: 20 },
    }));

    const retrieve = retrieveStep(steps);
    expect(retrieve?.retrieved?.count).toBe(1);
    expect(retrieve?.shape?.collections).toEqual(["Orders"]);
  });
});
