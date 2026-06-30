/**
 * The turn trace collector — the one place a turn's trace is assembled.
 *
 * A turn is described by stages that each know their own outcome (the router
 * knows the tool it chose, the tool stage knows what it retrieved, the answer
 * stage knows how long the model took). Each of them reports a step, and this
 * collector is where those steps become the bounded record that is persisted
 * with the transcript.
 *
 * The bounds live here rather than at the call sites, so no stage can bypass
 * them: `tree_data` is a single Weaviate text property that already grows
 * with every turn, and the trace is not allowed to make that worse.
 */

import type { AppliedAggregation } from "@enviria/contracts";
import type {
  AppliedFilter,
  AppliedFilterClause,
  RawCall,
  RawCallPatch,
  ToolFailure,
  TraceRetrieval,
  TraceStep,
  TurnReplay,
  TurnTrace,
} from "../../domain/trace";
import type { TraceRecorder, TraversalSummary } from "../../domain/trace";

/** How many steps a turn may describe. */
export const TRACE_MAX_STEPS = 20;
/** How long a decision reason may be. */
export const TRACE_MAX_REASON_CHARS = 500;
/** How long a thinking summary may be. */
export const TRACE_MAX_SUMMARY_CHARS = 800;
/** How long a note may be. */
export const TRACE_MAX_NOTE_CHARS = 300;
/** How many retrieved sources a step may list. */
export const TRACE_MAX_SOURCES = 10;
/** How long a retrieved source's title may be. */
export const TRACE_MAX_SOURCE_TITLE_CHARS = 120;
/** How many issues a reflection may list. */
export const TRACE_MAX_ISSUES = 5;
/** How long one issue may be. */
export const TRACE_MAX_ISSUE_CHARS = 200;
/**
 * How many tool failures a turn may list.
 *
 * A turn that failed five times has already said everything there is to say
 * about its failures; the sixth would not teach the reader anything the fifth
 * did not, and the list is written next to the transcript.
 */
export const TRACE_MAX_FAILURES = 5;
/**
 * How long one failure's error may be.
 *
 * The error is the tool's own words, which can be a stack trace, a driver's
 * report or a sentence. Three hundred characters is enough to see what
 * happened without carrying the whole of it into the transcript.
 */
export const TRACE_MAX_FAILURE_CHARS = 300;
/**
 * How long a revised answer may be.
 *
 * A revised answer is a whole answer, so it is the one field the trace can be
 * large because of. Two thousand characters is a paragraph — enough to offer a
 * better answer in full — and it is bounded because `tree_data` is a single
 * text property that already grows with every turn.
 */
export const TRACE_MAX_REVISED_ANSWER_CHARS = 2000;
/**
 * How long the filter's text may be.
 *
 * A filter is written by a model and can be arbitrarily long; four hundred
 * characters is enough to show what was asked for.
 */
export const TRACE_MAX_FILTER_CHARS = 400;
/** How many clauses of a filter may be listed. */
export const TRACE_MAX_FILTER_CLAUSES = 20;
/**
 * How long one clause's value may be.
 *
 * The value is the tenant's own text when a filter compares a text, so it is
 * clipped like every other thing the trace carries.
 */
export const TRACE_MAX_FILTER_VALUE_CHARS = 200;
/**
 * How many collections an aggregation may list.
 *
 * A turn may aggregate over several collections at once, but the trace is a
 * record of what happened rather than a listing of everything that could have
 * happened, so a long list of collections is clipped.
 */
export const TRACE_MAX_AGGREGATION_COLLECTIONS = 10;
/**
 * How many metrics an aggregation may list.
 *
 * The metrics are what the turn asked the database to compute, and a turn
 * rarely asks for more than a handful; the list is clipped so a model that
 * writes many cannot grow the trace without bound.
 */
export const TRACE_MAX_AGGREGATION_METRICS = 20;
/**
 * How long one name of an aggregation may be.
 *
 * The collection names, the property names and the group-by are written by a
 * model and are as long as it likes them to be; one hundred and twenty
 * characters is enough to name a collection and a property.
 */
export const TRACE_MAX_AGGREGATION_NAME_CHARS = 120;

/** Where a raw call goes when the tenant has opted into raw capture. */
export type RawCallSink = (call: RawCall) => void;

export interface TurnTraceRecorderOptions {
  /**
   * Whether this tenant may have its wire traffic buffered.
   *
   * The tenant's `RAW_AUDIT_ENABLED` setting, resolved by the caller. The
   * recorder is the gate rather than the caller, so a stage that hands over a
   * sink cannot turn raw capture on behind the tenant's back.
   */
  rawEnabled?: boolean;
  /** Where a raw call goes. Only used when `rawEnabled` is true. */
  rawSink?: RawCallSink;
  /** When the turn started; the trace's duration is measured from here. */
  startedAt?: number;
  /**
   * The rating this turn re-runs another turn with.
   *
   * Present only on a re-run: the marker is what tells the second answer from
   * the first one.
   */
  replay?: TurnReplay;
}

/**
 * Clip a step to what may be persisted.
 *
 * The counts stay honest — a turn that retrieved 200 documents still says so —
 * but the list it shows is clipped, because the list is what is written down.
 */
function boundStep(step: TraceStep): TraceStep {
  const bounded: TraceStep = { ...step };
  if (bounded.reason !== undefined) {
    bounded.reason = bounded.reason.slice(0, TRACE_MAX_REASON_CHARS);
  }
  if (bounded.thinking_summary !== undefined) {
    bounded.thinking_summary = bounded.thinking_summary.slice(0, TRACE_MAX_SUMMARY_CHARS);
  }
  if (bounded.note !== undefined) {
    bounded.note = bounded.note.slice(0, TRACE_MAX_NOTE_CHARS);
  }
  if (bounded.retrieved !== undefined) {
    bounded.retrieved = boundRetrieval(bounded.retrieved);
  }
  if (bounded.issues !== undefined) {
    bounded.issues = bounded.issues
      .slice(0, TRACE_MAX_ISSUES)
      .map((issue) => issue.slice(0, TRACE_MAX_ISSUE_CHARS));
  }
  if (bounded.revised_answer !== undefined) {
    bounded.revised_answer = bounded.revised_answer.slice(0, TRACE_MAX_REVISED_ANSWER_CHARS);
  }
  if (bounded.filter !== undefined) {
    bounded.filter = boundFilter(bounded.filter);
  }
  if (bounded.aggregation !== undefined) {
    bounded.aggregation = boundAggregation(bounded.aggregation);
  }
  return bounded;
}

/**
 * Clip an aggregation to what may be persisted.
 *
 * The names are the model's own words and are clipped like every other thing
 * the trace carries; the counts are the database's and stay honest, because a
 * reader shown a clipped count would be shown a wrong one.
 */
function boundAggregation(aggregation: AppliedAggregation): AppliedAggregation {
  return {
    collections: aggregation.collections
      .slice(0, TRACE_MAX_AGGREGATION_COLLECTIONS)
      .map((collection) => collection.slice(0, TRACE_MAX_AGGREGATION_NAME_CHARS)),
    metrics: aggregation.metrics.slice(0, TRACE_MAX_AGGREGATION_METRICS).map((metric) => ({
      ...metric,
      ...(metric.property === undefined
        ? {}
        : { property: metric.property.slice(0, TRACE_MAX_AGGREGATION_NAME_CHARS) }),
    })),
    ...(aggregation.group_by === undefined
      ? {}
      : { group_by: aggregation.group_by.slice(0, TRACE_MAX_AGGREGATION_NAME_CHARS) }),
    groups: aggregation.groups,
    count: aggregation.count,
  };
}

/**
 * Clip a filter to what may be persisted.
 *
 * The text and the clauses are two views of one filter, so both are clipped:
 * a filter whose text was cut and whose clauses were not would tell the reader
 * two different things.
 */
function boundFilter(filter: AppliedFilter): AppliedFilter {
  return {
    text: filter.text.slice(0, TRACE_MAX_FILTER_CHARS),
    clauses: filter.clauses.slice(0, TRACE_MAX_FILTER_CLAUSES).map(boundClause),
  };
}

/** Clip one clause's value — a text value is the tenant's own, and can be long. */
function boundClause(clause: AppliedFilterClause): AppliedFilterClause {
  const value = clause.value;
  if (typeof value !== "string") return clause;
  return { ...clause, value: value.slice(0, TRACE_MAX_FILTER_VALUE_CHARS) };
}

function boundRetrieval(retrieval: TraceRetrieval): TraceRetrieval {
  return {
    count: retrieval.count,
    sources: retrieval.sources.slice(0, TRACE_MAX_SOURCES).map((source) => ({
      ...source,
      title: source.title.slice(0, TRACE_MAX_SOURCE_TITLE_CHARS),
    })),
  };
}

/**
 * Collects one turn's trace.
 *
 * The recorder is handed to the stages as a `TraceRecorder`, so a stage that
 * does not know about tracing is unaffected by it.
 */
export class TurnTraceRecorder implements TraceRecorder {
  private readonly steps: TraceStep[] = [];
  /** The raw calls of this turn, by id, so a streaming call can be completed. */
  private readonly calls = new Map<string, RawCall>();
  private readonly rawEnabled: boolean;
  private readonly rawSink: RawCallSink | undefined;
  private readonly startedAt: number;
  /** What the turn's walk did, once it is known. */
  private traversal: TraversalSummary | undefined;
  /** The rating this turn re-runs another turn with, when it is one. */
  private readonly replay: TurnReplay | undefined;

  constructor(options: TurnTraceRecorderOptions = {}) {
    this.rawEnabled = options.rawEnabled === true;
    this.rawSink = options.rawSink;
    this.startedAt = options.startedAt ?? Date.now();
    this.replay = options.replay;
  }

  /** Record one step of the turn. Steps past the cap are dropped. */
  recordStep(step: TraceStep): void {
    if (this.steps.length >= TRACE_MAX_STEPS) return;
    this.steps.push(boundStep(step));
  }

  /**
   * Record what the turn's walk did.
   *
   * The last walk wins: a turn walks one graph, and a second report would be a
   * second walk the reader was never shown.
   */
  recordTraversal(summary: TraversalSummary): void {
    this.traversal = summary;
  }

  /**
   * Record one model call.
   *
   * Nothing is kept when the tenant has not opted into raw capture: the call
   * never reaches the buffer, and the recorder does not hold it either.
   */
  recordCall(call: RawCall): void {
    if (!this.rawEnabled || !this.rawSink) return;
    this.calls.set(call.id, call);
    this.rawSink(call);
  }

  /**
   * Complete a call that was recorded before its answer was known.
   *
   * A streaming call is written when the response headers arrive and again
   * when the stream ends, so the completed call replaces the first one.
   */
  completeCall(id: string, patch: RawCallPatch): void {
    if (!this.rawEnabled || !this.rawSink) return;
    const existing = this.calls.get(id);
    if (!existing) return;
    const merged: RawCall = { ...existing };
    if (patch.response !== undefined) merged.response = patch.response;
    if (patch.duration_ms !== undefined) merged.duration_ms = patch.duration_ms;
    if (patch.error !== undefined) merged.error = patch.error;
    this.calls.set(id, merged);
    this.rawSink(merged);
  }

  /** The trace as it is persisted next to the transcript. */
  toPersisted(): TurnTrace {
    return {
      version: 1,
      steps: [...this.steps],
      duration_ms: Math.max(0, Date.now() - this.startedAt),
      // A turn that walked nothing says nothing: the fields are the walk's,
      // and there was no walk.
      ...(this.traversal ? { hops: this.traversal.hops } : {}),
      ...(this.traversal ? { budget_hit: this.traversal.budgetHit } : {}),
      // A rule that never fired is not a fact about the turn: the field is
      // left out rather than filled with a null the reader would have to read.
      ...(this.traversal?.ruleFired ? { rule_fired: this.traversal.ruleFired } : {}),
      // The tools that failed, and whether the turn went on to work: a reader
      // who cannot see the failure cannot tell a turn that found nothing from
      // a turn whose search broke.
      ...(this.traversal?.failures?.length
        ? { tool_failures: boundFailures(this.traversal.failures) }
        : {}),
      // Which turn this one re-runs, and with what rating. Absent on an
      // ordinary turn: a re-run is an event of the turn, and a turn that is
      // not a re-run says nothing about one. The marker is built here, from
      // its two facts, so the trace carries the marker and not the context the
      // re-run was given.
      ...(this.replay
        ? { rerun_of: { query_id: this.replay.query_id, feedback: this.replay.feedback } }
        : {}),
    };
  }
}

/**
 * Clip the failures of a turn to what may be persisted.
 *
 * The count is honest — a turn that failed five times says five — but the list
 * is clipped and each error is shortened, because the list is what is written
 * down and an error can be as long as a stack trace.
 */
function boundFailures(failures: ToolFailure[]): ToolFailure[] {
  return failures.slice(0, TRACE_MAX_FAILURES).map((failure) => ({
    ...failure,
    error: failure.error.slice(0, TRACE_MAX_FAILURE_CHARS),
  }));
}
