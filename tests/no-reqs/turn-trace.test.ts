/**
 * turn-trace.test.ts — the trace collector and its bounds.
 *
 * Offline: the collector is a pure in-memory object, so every bound and every
 * raw-call rule is assertable without Postgres, Weaviate or a model.
 *
 * The bounds are the point of this file. `tree_data` is one Weaviate text
 * property that already grows with every turn, and the trace is written into
 * it, so a step that is not clipped is a step that quietly makes every
 * conversation heavier forever.
 */

import { describe, it, expect } from "bun:test";
import {
  TurnTraceRecorder,
  TRACE_MAX_AGGREGATION_COLLECTIONS,
  TRACE_MAX_AGGREGATION_METRICS,
  TRACE_MAX_AGGREGATION_NAME_CHARS,
  TRACE_MAX_FILTER_CHARS,
  TRACE_MAX_FILTER_CLAUSES,
  TRACE_MAX_FILTER_VALUE_CHARS,
  TRACE_MAX_NOTE_CHARS,
  TRACE_MAX_REASON_CHARS,
  TRACE_MAX_SOURCES,
  TRACE_MAX_SOURCE_TITLE_CHARS,
  TRACE_MAX_STEPS,
  TRACE_MAX_SUMMARY_CHARS,
} from "../../src/application/trace/turn-trace";
import type { RawCall } from "../../src/domain/trace";

const call = (over: Partial<RawCall> = {}): RawCall => ({
  id: "answer-1",
  kind: "answer",
  model: "test-model",
  provider: "local",
  url: "http://localhost:8081/v1/chat/completions",
  request: { model: "test-model", messages: [] },
  started_at: 1_000,
  duration_ms: 12,
  ...over,
});

describe("TurnTraceRecorder — collecting steps", () => {
  it("keeps the steps in the order they were reported", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({ kind: "route", tool: "query", reason: "asked about orders" });
    recorder.recordStep({ kind: "retrieve", retrieved: { count: 2, sources: [] } });
    recorder.recordStep({ kind: "answer", model: "test-model", provider: "local" });

    const trace = recorder.toPersisted();
    expect(trace.version).toBe(1);
    expect(trace.steps.map((step) => step.kind)).toEqual(["route", "retrieve", "answer"]);
  });

  it("reports the turn's duration", () => {
    const recorder = new TurnTraceRecorder({ startedAt: Date.now() - 250 });
    expect(recorder.toPersisted().duration_ms).toBeGreaterThanOrEqual(250);
  });
});

describe("TurnTraceRecorder — the bounds", () => {
  it("clips a decision reason", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({ kind: "route", reason: "x".repeat(TRACE_MAX_REASON_CHARS + 500) });
    expect(recorder.toPersisted().steps[0]?.reason).toHaveLength(TRACE_MAX_REASON_CHARS);
  });

  it("clips a thinking summary", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "answer",
      thinking: "summarized",
      thinking_summary: "y".repeat(TRACE_MAX_SUMMARY_CHARS + 500),
    });
    expect(recorder.toPersisted().steps[0]?.thinking_summary).toHaveLength(TRACE_MAX_SUMMARY_CHARS);
  });

  it("clips a note", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({ kind: "answer", note: "z".repeat(TRACE_MAX_NOTE_CHARS + 500) });
    expect(recorder.toPersisted().steps[0]?.note).toHaveLength(TRACE_MAX_NOTE_CHARS);
  });

  it("keeps at most twenty steps", () => {
    const recorder = new TurnTraceRecorder();
    for (let i = 0; i < TRACE_MAX_STEPS + 7; i++) {
      recorder.recordStep({ kind: "answer", note: `step ${i}` });
    }
    const steps = recorder.toPersisted().steps;
    expect(steps).toHaveLength(TRACE_MAX_STEPS);
    expect(steps[TRACE_MAX_STEPS - 1]?.note).toBe(`step ${TRACE_MAX_STEPS - 1}`);
  });

  it("keeps at most ten sources, with clipped titles, but an honest count", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "retrieve",
      retrieved: {
        count: 200,
        sources: Array.from({ length: 30 }, (_, i) => ({
          title: `t`.repeat(TRACE_MAX_SOURCE_TITLE_CHARS + 20) + i,
          id: `doc-${i}`,
        })),
      },
    });
    const retrieved = recorder.toPersisted().steps[0]?.retrieved;
    expect(retrieved?.count).toBe(200);
    expect(retrieved?.sources).toHaveLength(TRACE_MAX_SOURCES);
    expect(retrieved?.sources[0]?.title).toHaveLength(TRACE_MAX_SOURCE_TITLE_CHARS);
    expect(retrieved?.sources[0]?.id).toBe("doc-0");
  });

  it("clips the filter's text", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "retrieve",
      filter: {
        text: "f".repeat(TRACE_MAX_FILTER_CHARS + 500),
        clauses: [{ operator: "=", property: "name", value: "Acme" }],
      },
    });
    expect(recorder.toPersisted().steps[0]?.filter?.text).toHaveLength(TRACE_MAX_FILTER_CHARS);
  });

  it("keeps at most twenty clauses of the filter", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "retrieve",
      filter: {
        text: "a filter",
        clauses: Array.from({ length: 30 }, (_, i) => ({
          operator: "=",
          property: `p${i}`,
          value: i,
        })),
      },
    });
    const clauses = recorder.toPersisted().steps[0]?.filter?.clauses;
    expect(clauses).toHaveLength(TRACE_MAX_FILTER_CLAUSES);
    expect(clauses?.[0]?.property).toBe("p0");
  });

  it("clips a clause's value", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "retrieve",
      filter: {
        text: "a filter",
        clauses: [
          {
            operator: "=",
            property: "name",
            value: "v".repeat(TRACE_MAX_FILTER_VALUE_CHARS + 500),
          },
        ],
      },
    });
    const value = recorder.toPersisted().steps[0]?.filter?.clauses[0]?.value;
    expect(typeof value === "string" ? value.length : 0).toBe(TRACE_MAX_FILTER_VALUE_CHARS);
  });

  it("leaves a number value alone", () => {
    // A number is short by nature; clipping it would change what it says.
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "retrieve",
      filter: { text: "a filter", clauses: [{ operator: ">", property: "amount", value: 500 }] },
    });
    expect(recorder.toPersisted().steps[0]?.filter?.clauses[0]?.value).toBe(500);
  });

  it("keeps at most ten collections of an aggregation, with clipped names", () => {
    // The collection names are the model's own words, so they are as long as
    // it likes them to be; the counts that came back stay honest.
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "aggregate",
      aggregation: {
        collections: Array.from(
          { length: 30 },
          (_, i) => `c`.repeat(TRACE_MAX_AGGREGATION_NAME_CHARS + 20) + i,
        ),
        metrics: [{ metric: "COUNT" }],
        groups: 4,
        count: 1234,
      },
    });
    const aggregation = recorder.toPersisted().steps[0]?.aggregation;
    expect(aggregation?.collections).toHaveLength(TRACE_MAX_AGGREGATION_COLLECTIONS);
    expect(aggregation?.collections[0]).toHaveLength(TRACE_MAX_AGGREGATION_NAME_CHARS);
    expect(aggregation?.groups).toBe(4);
    expect(aggregation?.count).toBe(1234);
  });

  it("keeps at most twenty metrics of an aggregation, with clipped properties", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "aggregate",
      aggregation: {
        collections: ["Orders"],
        metrics: Array.from({ length: 30 }, (_, i) => ({
          property: `p`.repeat(TRACE_MAX_AGGREGATION_NAME_CHARS + 20) + i,
          metric: "MEAN",
        })),
        groups: 1,
        count: 10,
      },
    });
    const metrics = recorder.toPersisted().steps[0]?.aggregation?.metrics;
    expect(metrics).toHaveLength(TRACE_MAX_AGGREGATION_METRICS);
    expect(metrics?.[0]?.property).toHaveLength(TRACE_MAX_AGGREGATION_NAME_CHARS);
    expect(metrics?.[0]?.metric).toBe("MEAN");
  });

  it("clips the group-by of an aggregation", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordStep({
      kind: "aggregate",
      aggregation: {
        collections: ["Orders"],
        metrics: [{ metric: "COUNT" }],
        group_by: "g".repeat(TRACE_MAX_AGGREGATION_NAME_CHARS + 500),
        groups: 2,
        count: 20,
      },
    });
    expect(recorder.toPersisted().steps[0]?.aggregation?.group_by).toHaveLength(
      TRACE_MAX_AGGREGATION_NAME_CHARS,
    );
  });
});

describe("TurnTraceRecorder — raw calls", () => {
  it("forwards a call to the sink when the tenant has opted in", () => {
    const seen: RawCall[] = [];
    const recorder = new TurnTraceRecorder({
      rawEnabled: true,
      rawSink: (c) => seen.push(c),
    });
    recorder.recordCall(call());
    expect(seen).toHaveLength(1);
    expect(seen[0]?.id).toBe("answer-1");
  });

  it("keeps nothing when raw capture is off, even with a sink", () => {
    const seen: RawCall[] = [];
    const recorder = new TurnTraceRecorder({
      rawEnabled: false,
      rawSink: (c) => seen.push(c),
    });
    recorder.recordCall(call());
    expect(seen).toHaveLength(0);
  });

  it("completes a streaming call with its answer", () => {
    const seen: RawCall[] = [];
    const recorder = new TurnTraceRecorder({
      rawEnabled: true,
      rawSink: (c) => seen.push(c),
    });
    recorder.recordCall(call());
    recorder.completeCall("answer-1", { response: { text: "the answer" }, duration_ms: 900 });

    expect(seen).toHaveLength(2);
    expect(seen[1]?.response).toEqual({ text: "the answer" });
    expect(seen[1]?.duration_ms).toBe(900);
    // The request and the start time are not lost by the completion.
    expect(seen[1]?.request).toEqual(call().request);
    expect(seen[1]?.started_at).toBe(1_000);
  });

  it("ignores the completion of a call it never saw", () => {
    const seen: RawCall[] = [];
    const recorder = new TurnTraceRecorder({
      rawEnabled: true,
      rawSink: (c) => seen.push(c),
    });
    recorder.completeCall("answer-404", { response: "nope" });
    expect(seen).toHaveLength(0);
  });

  it("keeps no raw call at all when the tenant has not opted in", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordCall(call());
    recorder.completeCall("answer-1", { response: "nope" });
    expect(recorder.toPersisted().steps).toHaveLength(0);
  });
});
