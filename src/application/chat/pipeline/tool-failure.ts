/**
 * tool-failure.ts — one place that says what a failed tool did.
 *
 * A failure reaches three readers: the router, which has to choose another
 * road; the model, which has to know that the tool broke rather than answer as
 * though the knowledge base had nothing to say; and the reader, who has to be
 * told rather than left to guess why the answer is thin.
 *
 * All three read the same sentence. Building it in three places is how a
 * reader ends up with an answer that says the search failed while the trace
 * says something else — so the sentence is built here, once, and only the
 * framing around it differs.
 */

import type { ToolFailure } from "@enviria/contracts";
import { isToolName, type ToolName } from "../../../domain/graph/tool-registry";
import type { Messages } from "../../../domain/locales/types";

/**
 * The name a reader knows the tool by.
 *
 * The failure carries the machine id, because the trace is shared with the
 * frontend and the id is what the reader's own labels are keyed by. A tool
 * this build does not know keeps its id: a name is better than a blank.
 */
export function toolLabel(tool: string, messages: Messages): string {
  const labels: Record<ToolName, string> = messages.graph.tools;
  return isToolName(tool) ? labels[tool] : tool;
}

/**
 * One failure, in one sentence, in the reader's language.
 *
 * The tool's own words for the error are kept: a reader who can see why the
 * tool broke can act on it, and a paraphrase would lose the only detail that
 * says which door was closed.
 */
export function failureSentence(failure: ToolFailure, messages: Messages): string {
  return messages.chat.toolFailed
    .replace("{tool}", toolLabel(failure.tool, messages))
    .replace("{error}", failure.error);
}

/**
 * The failures worth telling the reader about, once each.
 *
 * The walk retries a tool that failed, and a tool that fails for the same
 * reason every time leaves one entry per attempt. The reader does not need to
 * be told the same thing twice: identical tool+error pairs collapse to the
 * first, in order. The trace keeps every attempt — this is only what the
 * reader-facing notice, the model's section and the banner are built from.
 */
export function distinctFailures(failures: readonly ToolFailure[]): ToolFailure[] {
  const seen = new Set<string>();
  const distinct: ToolFailure[] = [];
  for (const failure of failures) {
    const key = `${failure.tool}\u0000${failure.error}`;
    if (seen.has(key)) continue;
    seen.add(key);
    distinct.push(failure);
  }
  return distinct;
}

/**
 * Every failure of the turn, one sentence per line.
 *
 * Empty for a turn where nothing failed: a failure is an event of the turn,
 * and a turn with none says nothing about one.
 */
export function failureNotice(failures: readonly ToolFailure[], messages: Messages): string {
  return distinctFailures(failures)
    .map((failure) => failureSentence(failure, messages))
    .join("\n");
}

/**
 * The section the model reads when a tool failed.
 *
 * The model has to know: without it, a turn whose search broke is answered as
 * though the documents did not exist, which is a lie the reader cannot see
 * through. The section is empty for a turn where nothing failed, so the prompt
 * of an ordinary turn is unchanged.
 */
export function failureSection(failures: readonly ToolFailure[], messages: Messages): string {
  if (failures.length === 0) return "";
  return [
    "### TOOL FAILURES",
    "A tool failed during this turn. Say what failed in your answer; do not answer as if the tool worked.",
    "",
    ...distinctFailures(failures).map((failure) => `- ${failureSentence(failure, messages)}`),
  ].join("\n");
}

/**
 * The answer a turn whose ERP reads all failed gives instead of asking the
 * answer model. With no records and an unrecovered Silkode failure the model
 * would invent rows from whatever else the prompt carries — decided writes are
 * user-scoped, not conversation-scoped, so old test leads read like an answer.
 * The lead-in is deterministic and localized; the failure banner the answer
 * stage appends after it names the concrete error.
 *
 * A tool's own deterministic answer, retrieved records, a recovered failure or
 * a different tool's failure all leave the turn as it was.
 */
export function erpReadFailureAnswer(
  deterministicAnswer: string | undefined,
  recordCount: number,
  failures: readonly ToolFailure[],
  messages: Messages,
): string | undefined {
  if (deterministicAnswer !== undefined || recordCount > 0) return deterministicAnswer;
  const erpFailed = failures.some((failure) => failure.tool === "silkode" && !failure.recovered);
  if (!erpFailed) return undefined;
  // A model that could not be reached is not a Silkode fault, and the ERP
  // failure text promises an error below that the reader never sees: the plain
  // notice is the whole answer.
  return failures.some((failure) => failure.error === messages.chat.modelBusy)
    ? messages.chat.modelBusy
    : messages.chat.erpReadFailed;
}
