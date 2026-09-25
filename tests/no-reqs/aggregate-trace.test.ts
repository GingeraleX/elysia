/**
 * The aggregation of a turn is recorded in the turn's trace.
 *
 * A turn that aggregated did not retrieve: the numbers came from the database,
 * computed over every record that matched. So the trace says "aggregate" — and
 * the reader can see what was computed, over how many records, and how the
 * records were split.
 *
 * The tool stage is the seam. The aggregate tool reports what it computed and
 * the stage records it on the step it already records, which is why the two can
 * never drift apart.
 *
 * The tool is injected, because the aggregation is computed by the aggregate
 * tool (R9) and not by the stage: the stage's business is to carry it, not to
 * invent it.
 */
import { describe, expect, it } from "bun:test";
import type { AppliedAggregation } from "@enviria/contracts";
import {
  builtinToolDispatch,
  runToolStage,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tool-stage";
import type { AgentDecision } from "../../src/application/agents/agent-decision";
import type { TraceRecorder, TraceStep } from "../../src/domain/trace";
import { getMessages } from "../../src/domain/locales";
import { makeService } from "./support/chat-turn-harness";

const DECISION: AgentDecision = { tool: "aggregate", reasoning: "", fallback: false };

const ENDPOINT = { url: "", apiKey: "test-key", model: "test-model", provider: "local" };

/** The aggregation a turn computed, as the trace carries it. */
const AGGREGATION: AppliedAggregation = {
  collections: ["Orders"],
  metrics: [{ property: "primary_value", metric: "MEAN" }],
  group_by: "status",
  groups: 2,
  count: 17,
};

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

/** Run the tool stage with the aggregate tool replaced, and return what it recorded. */
async function stageWith(tool: ToolDispatch["aggregate"]) {
  const dispatch: ToolDispatch = { ...builtinToolDispatch, aggregate: tool };
  const { recorder, steps } = fakeRecorder();
  const { service } = makeService();

  await runToolStage({
    service,
    decision: DECISION,
    emit: () => {},
    sendThinking: () => {},
    userId: "guest-fp",
    conversationId: "c",
    queryId: "q",
    query: "how many orders are there?",
    searchQuery: "how many orders are there?",
    collectionNames: ["Orders"],
    locale: "en",
    messages: getMessages("en"),
    agentPersona: {},
    complexEndpoint: ENDPOINT,
    baseEndpoint: ENDPOINT,
    settings: {},
    toolDispatch: dispatch,
    recorder,
  });

  return { steps };
}

/** The aggregate step of the turn, if it recorded one. */
const aggregateStep = (steps: TraceStep[]): TraceStep | undefined =>
  steps.find((step) => step.kind === "aggregate");

describe("the aggregation in the recorded step", () => {
  it("records the aggregation the turn computed", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "Aggregated 17 record(s).",
      aggregation: AGGREGATION,
    }));

    expect(aggregateStep(steps)?.aggregation).toEqual(AGGREGATION);
  });

  it("records the aggregation rather than a retrieval", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "Aggregated 17 record(s).",
      aggregation: AGGREGATION,
    }));

    // The turn computed statistics: it retrieved no documents, so a retrieval
    // step would be a step that never happened.
    expect(aggregateStep(steps)).toBeDefined();
    expect(steps.find((step) => step.kind === "retrieve")).toBeUndefined();
  });

  it("records the filter the aggregation applied", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "Aggregated 17 record(s).",
      filter: {
        text: "Filter.by_property('primary_value').greater_than(500)",
        clauses: [{ operator: ">", property: "primary_value", value: 500 }],
      },
      aggregation: AGGREGATION,
    }));

    expect(aggregateStep(steps)?.filter?.text).toContain("greater_than(500)");
  });

  it("records no aggregation for a turn that computed nothing", async () => {
    const { steps } = await stageWith(async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "Aggregated 0 record(s).",
    }));

    // Absent, not empty: a reader learns that the turn computed nothing from
    // the numbers the step carries, not from a missing field.
    const step = aggregateStep(steps);
    expect(step && "aggregation" in step).toBe(false);
  });
});
