/**
 * The turn trace — what a turn did, in a shape that survives a reload.
 *
 * The shapes themselves are shared with the frontend, which replays a persisted
 * trace out of a saved conversation, so they live in `@enviria/contracts`. This
 * module keeps the one thing that is the backend's alone: the port a turn
 * writes through.
 *
 * Two tiers, deliberately kept apart:
 *
 *   - the `TurnTrace` is small, bounded and persisted with the transcript, so
 *     the reasoning view can explain a turn that happened yesterday;
 *   - the `RawCall` is the verbatim wire traffic of one model call. It is far
 *     too large and too sensitive to be written next to tenant data, so it
 *     lives in an ephemeral buffer and is never persisted.
 */

import type { RawCall, RawCallPatch, RuleFired, ToolFailure, TraceStep } from "@enviria/contracts";

export type {
  AppliedFilter,
  AppliedFilterClause,
  ModelCallKind,
  RawCall,
  RawCallPatch,
  RuleFired,
  ThinkingState,
  ToolFailure,
  TraceRetrieval,
  TraceSource,
  TraceStep,
  TraceStepKind,
  TurnReplay,
  TurnTrace,
} from "@enviria/contracts";

/**
 * What the turn's walk did.
 *
 * The walk is the turn's shape: how many tools it ran, and whether the hop
 * budget ended it. It is a fact about the turn rather than a step of it, so it
 * is recorded once, on the trace itself.
 */
export interface TraversalSummary {
  /** How many tools the turn ran — one per hop. */
  hops: number;
  /** True when the hop budget ended the turn. */
  budgetHit: boolean;
  /**
   * The rule that decided a hop, when one did.
   *
   * Absent on a turn where the router decided every hop: a rule that never
   * fired is not a fact about the turn.
   */
  ruleFired?: RuleFired;
  /**
   * The tools that failed during the walk.
   *
   * Absent on a turn where nothing failed: a failure is an event of the turn,
   * and a turn with none says nothing about one.
   */
  failures?: ToolFailure[];
}

/**
 * Where a turn's trace and raw calls go.
 *
 * The port is deliberately small: the code that produces a turn does not know
 * whether it is being traced, and the code that stores a trace does not know
 * anything about turns.
 */
export interface TraceRecorder {
  /** Record one step of the turn. */
  recordStep(step: TraceStep): void;
  /**
   * Record what the turn's walk did.
   *
   * Optional: a stage that does not walk a graph records nothing, and a
   * recorder that does not collect walks ignores it.
   */
  recordTraversal?(summary: TraversalSummary): void;
  /**
   * Record one model call.
   *
   * A call is recorded under its id and a second record with the same id
   * completes the first: a streaming call has no response until its stream
   * ends, so the call is written twice. The recorder must therefore treat the
   * id as the key rather than append to a list.
   */
  recordCall(call: RawCall): void;
  /**
   * Complete a call that was recorded before its answer was known.
   *
   * The patch carries what only the end of the call can tell: the response,
   * the final duration, the reason it failed. A call that was never recorded
   * is ignored — there is nothing to complete.
   */
  completeCall(id: string, patch: RawCallPatch): void;
}
