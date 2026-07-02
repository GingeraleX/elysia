/**
 * One earlier turn, read back from a stored transcript.
 *
 * Two readers want the same thing: the reflection asks which earlier turns could
 * contradict this answer, and a recall asks which earlier turns hold the answer
 * itself. Both read a question, its answer and the documents that answer came
 * from, so the reading lives here rather than in either of them.
 *
 * The transcript is untrusted data — it comes back from a JSON column, and a
 * transcript saved before traces existed carries none — so every field is
 * checked before it is read.
 */

import { isRecord } from "../../shared/json-object";

/** One earlier turn, as the conversation's readers see it. */
export interface PriorTurn {
  /**
   * The turn's id.
   *
   * A rating is cast on a turn, not on a conversation, so a reader that wants to
   * know what the reader thought of an answer has to be able to name the turn it
   * was cast on. Empty when the transcript kept no id.
   */
  queryId: string;
  /** The question that was asked. */
  query: string;
  /** The answer that was given. */
  answer: string;
  /** The documents the turn retrieved — by title, as the trace names them. */
  sources: string[];
}

/**
 * The documents a stored turn retrieved.
 *
 * Only the retrieve step's source titles are read, and only when they really are
 * strings: a hand-edited trace can carry anything.
 */
function storedSourceTitles(trace: unknown): string[] {
  if (!isRecord(trace)) return [];
  const steps = trace.steps;
  if (!Array.isArray(steps)) return [];

  for (const step of steps) {
    if (!isRecord(step) || step.kind !== "retrieve") continue;
    const retrieved = step.retrieved;
    if (!isRecord(retrieved)) continue;
    const sources = retrieved.sources;
    if (!Array.isArray(sources)) continue;
    const titles: string[] = [];
    for (const source of sources) {
      if (isRecord(source) && typeof source.title === "string") titles.push(source.title);
    }
    return titles;
  }
  return [];
}

/**
 * The earlier turns of a conversation, in the order they happened.
 *
 * The transcript is a flat list — a question, then its answer, then the next
 * question — so the two halves are joined on the query id they share. A turn
 * whose question is missing still counts: an answer without its question is
 * worth reading, even if it cannot be quoted back.
 */
export function priorTurnsFrom(transcript: readonly unknown[]): PriorTurn[] {
  const questions = new Map<string, string>();
  for (const raw of transcript) {
    if (!isRecord(raw) || raw.role !== "user") continue;
    const id = typeof raw.query_id === "string" ? raw.query_id : "";
    const content = typeof raw.content === "string" ? raw.content : "";
    if (id) questions.set(id, content);
  }

  const turns: PriorTurn[] = [];
  for (const raw of transcript) {
    if (!isRecord(raw) || raw.role !== "assistant") continue;
    const id = typeof raw.query_id === "string" ? raw.query_id : "";
    turns.push({
      queryId: id,
      query: questions.get(id) ?? "",
      answer: typeof raw.content === "string" ? raw.content : "",
      sources: storedSourceTitles(raw.trace),
    });
  }
  return turns;
}
