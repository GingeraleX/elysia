/**
 * The strategy a turn retrieved with is recorded in the turn's trace.
 *
 * A reader of a saved conversation asks what the answer was read from: the
 * messages, the conversation around them, the documents, or the numbers the
 * database computed. "The answer came from a conversation" and "the answer came
 * from a document" are different claims, so the strategy belongs on the step
 * that carries what came back — a step with results and no strategy is a step
 * whose origin the reader cannot see.
 *
 * The tool stage is the seam. The handler reports the strategy it ran and the
 * stage records it on the step it already records, which is why the two can
 * never drift apart.
 *
 * The tool is injected, because the strategy is chosen by the structured
 * retrieval (R11) and not by the stage: the stage's business is to carry the
 * strategy, not to invent one.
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
  tool: "retrieve_structured",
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
async function stageWith(tool: ToolDispatch["retrieve_structured"]) {
  const dispatch: ToolDispatch = { ...builtinToolDispatch, retrieve_structured: tool };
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
    query: "what did they say about the invoice",
    searchQuery: "what did they say about the invoice",
    collectionNames: ["Messages"],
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

/** The step of the turn that carries what came back, if it recorded one. */
const toolStep = (steps: TraceStep[]): TraceStep | undefined =>
  steps.find((step) => step.tool === "retrieve_structured");

describe("the strategy in the recorded step", () => {
  it("records the strategy the turn retrieved with", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "read the conversation",
      strategy: { strategy: "conversation" },
    }));

    expect(toolStep(steps)?.strategy).toEqual({ strategy: "conversation" });
  });

  it("records why the model's own strategy was not used", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "read the documents",
      strategy: { strategy: "document", fallback: "unavailableStrategy" },
    }));

    expect(toolStep(steps)?.strategy).toEqual({
      strategy: "document",
      fallback: "unavailableStrategy",
    });
  });

  it("records no strategy for a tool that chose none", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "looked for the orders",
    }));

    // Absent, not empty: a reader learns that the turn chose no strategy from
    // the step's own kind, not from a missing field.
    const step = toolStep(steps);
    expect(step && "strategy" in step).toBe(false);
  });

  it("records the strategy on the same step that carries what came back", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [{ content: "A message", collection: "Messages" }],
      webResults: [],
      webSearchError: "",
      toolMessage: "read the messages",
      strategy: { strategy: "message" },
    }));

    const step = toolStep(steps);
    expect(step?.retrieved?.count).toBe(1);
    expect(step?.strategy?.strategy).toBe("message");
  });

  it("records an aggregate strategy as an aggregation, not a retrieval", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "computed the numbers",
      strategy: { strategy: "aggregate" },
      aggregation: { collections: ["Orders"], metrics: [], groups: 1, count: 3 },
    }));

    // A turn that computed statistics did not retrieve documents, so its step
    // says so — whatever the tool is called.
    const step = toolStep(steps);
    expect(step?.kind).toBe("aggregate");
    expect(step && "retrieved" in step).toBe(false);
  });
});
