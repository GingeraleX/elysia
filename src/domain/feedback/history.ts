import type { FeedbackHistory, TurnTrace } from "@enviria/contracts";

/**
 * The history a rating keeps.
 *
 * A rating is a number; what makes it useful is the turn it was cast on. This
 * module says what that turn consists of — the question, the answer, the
 * collections it looked at and the trace that says how it got there — and how
 * a stored history is read back.
 *
 * The trace carries the rest of the history: the shape of the search the model
 * wrote, the records it retrieved and the reflection's verdict are all steps
 * of it. Copying them out field by field would make two copies of one fact,
 * and the two would drift.
 */

/**
 * The parts of a stored turn the history is read from.
 *
 * Stated here rather than imported from the store, so the rule does not depend
 * on the layer that happens to hold the rows: a turn that answers these
 * questions is enough, whatever wrote it.
 */
export interface TurnLike {
  query_id?: string;
  role?: string;
  content?: string;
  collections?: unknown;
  trace?: unknown;
}

/**
 * The history of the turn a rating was cast on.
 *
 * Null when the transcript does not hold that turn: a rating on a turn nobody
 * can see again keeps the rating and nothing else, and says so rather than
 * pretending to a history it does not have.
 */
export function historyFromTurns(
  turns: readonly TurnLike[],
  queryId: string,
): FeedbackHistory | null {
  const question = turns.find((turn) => turn?.query_id === queryId && turn?.role === "user");
  const answer = turns.find((turn) => turn?.query_id === queryId && turn?.role === "assistant");
  if (!question || !answer) return null;

  const history: FeedbackHistory = {
    query: String(question.content ?? ""),
    answer: String(answer.content ?? ""),
  };
  const collections = answer.collections;
  if (Array.isArray(collections)) {
    history.collections = collections.filter((name): name is string => typeof name === "string");
  }
  const trace = storedTrace(answer.trace);
  if (trace) history.trace = trace;
  return history;
}

/**
 * A stored history, read back from the record it was kept in.
 *
 * The value is JSON written by this build, but it comes back through a
 * database that holds other tenants' rows too, so it is read the way the
 * frontend reads a trace: field by field, and dropped when it does not make
 * sense. A history that cannot be read is no history — a replay of nothing is
 * not a replay.
 */
export function parseFeedbackHistory(raw: unknown): FeedbackHistory | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as {
    query?: unknown;
    answer?: unknown;
    collections?: unknown;
    trace?: unknown;
  };
  if (typeof candidate.query !== "string" || typeof candidate.answer !== "string") return null;

  const history: FeedbackHistory = { query: candidate.query, answer: candidate.answer };
  if (Array.isArray(candidate.collections)) {
    history.collections = candidate.collections.filter(
      (name): name is string => typeof name === "string",
    );
  }
  const trace = storedTrace(candidate.trace);
  if (trace) history.trace = trace;
  return history;
}

/**
 * The trace of a stored turn, when the value is one.
 *
 * A trace is written by this build and read back as JSON, so it is either the
 * trace or nothing: a value that is not shaped like one is dropped rather than
 * half-believed.
 */
function storedTrace(value: unknown): TurnTrace | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Partial<TurnTrace>;
  if (candidate.version !== 1 || !Array.isArray(candidate.steps)) return undefined;
  return candidate as TurnTrace;
}
