/**
 * turn-trace-traversal.test.ts — the walk's own record in the turn trace.
 *
 * A turn that walks a graph runs a tool per hop, and the trace says how many
 * hops it took. It says more than that when the walk stopped early: a turn the
 * hop budget ended says so, because a turn that looks like it chose to stop and
 * a turn that was cut short are two different things for the reader.
 *
 * Offline: the collector is a pure in-memory object, so every rule is
 * assertable without Postgres, Weaviate or a model.
 */

import { describe, it, expect } from "bun:test";
import { TurnTraceRecorder } from "../../src/application/trace/turn-trace";

describe("TurnTraceRecorder — the walk", () => {
  it("records how many hops the turn took", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordTraversal({ hops: 3, budgetHit: false });

    expect(recorder.toPersisted().hops).toBe(3);
  });

  it("records that the hop budget ended the turn", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordTraversal({ hops: 5, budgetHit: true });

    const trace = recorder.toPersisted();
    expect(trace.budget_hit).toBe(true);
    expect(trace.hops).toBe(5);
  });

  it("records a turn that ended on its own as a turn that was not cut short", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordTraversal({ hops: 2, budgetHit: false });

    expect(recorder.toPersisted().budget_hit).toBe(false);
  });

  it("says nothing about a walk it never took", () => {
    const recorder = new TurnTraceRecorder();

    const trace = recorder.toPersisted();
    expect(trace.hops).toBeUndefined();
    expect(trace.budget_hit).toBeUndefined();
  });

  it("records that a rule decided a hop", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordTraversal({ hops: 2, budgetHit: false, ruleFired: { tool: "query" } });

    expect(recorder.toPersisted().rule_fired).toEqual({ tool: "query" });
  });

  it("says nothing about a rule that never fired", () => {
    const recorder = new TurnTraceRecorder();
    recorder.recordTraversal({ hops: 2, budgetHit: false });

    expect(recorder.toPersisted().rule_fired).toBeUndefined();
  });
});
