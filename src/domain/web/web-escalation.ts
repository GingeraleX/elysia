/**
 * When a turn that found nothing should look on the web.
 *
 * The corpus is the tenant's own answer, and it is the right one for a
 * question about their business. A question about the outside world — the
 * weather, a score, what happened today — is not in the documents, and a turn
 * that searched them and found nothing has nothing to say about it.
 *
 * So the corpus is the first route and the web is the second: a turn whose
 * corpus came back empty, and whose question is about the outside world, looks
 * on the web rather than answering "no documents found". The reader does not
 * have to ask for the internet a second time — the turn goes and looks.
 *
 * The policy lives in the domain because two callers read it: the walk, which
 * decides whether to run the second route, and the tool stage, which decides
 * whether the corpus's emptiness is worth reporting to the answer. They must
 * agree: a turn that looks on the web cannot also tell the model that the
 * documents had nothing.
 *
 * The counterpart of `web-intent.ts`: that module says whether a question is
 * about the internet at all, this one says what to do when the corpus says no.
 */

import type { ToolName } from "../graph/tool-registry";
import { webIntent } from "./web-intent";

/**
 * The tool that reads the tenant's own documents.
 *
 * Its emptiness is a fact about the corpus: the question it was asked is not
 * in the documents. The other tools read something else — the conversation,
 * the ERP, the live records — and their emptiness says nothing about that.
 */
const CORPUS_TOOLS: readonly ToolName[] = ["query"];

/** Whether a tool reads the tenant's own documents. */
export function isCorpusTool(tool: ToolName): boolean {
  return CORPUS_TOOLS.includes(tool);
}

/** What the walk tells the policy about the route that just ran. */
export interface WebEscalationRequest {
  /** The question the reader asked. */
  question: string;
  /** The tool that ran. */
  tool: ToolName;
  /** The records it brought back. */
  records: number;
}

/**
 * Whether the turn should look on the web after this route came back empty.
 *
 * Three things have to hold: the route is the corpus, the corpus found
 * nothing, and the question is one the documents were never going to answer.
 */
export function shouldEscalateToWeb(request: WebEscalationRequest): boolean {
  if (!isCorpusTool(request.tool)) return false;
  if (request.records > 0) return false;
  return webIntent(request.question) !== "none";
}

/**
 * Whether the corpus's emptiness is worth telling the answer about.
 *
 * An outside-world question that finds nothing in the documents is answered
 * from the web instead, and the "no documents found" notice would contradict
 * the answer the turn is about to give. A question about the tenant's own
 * business still reports it: nothing else is going to answer it.
 */
export function reportsCorpusEmptiness(request: {
  /** The question the reader asked. */
  question: string;
  /** The tool that ran. */
  tool: ToolName;
  /** Whether this turn can search the web at all. */
  webAvailable: boolean;
}): boolean {
  if (!isCorpusTool(request.tool)) return true;
  if (!request.webAvailable) return true;
  return webIntent(request.question) === "none";
}
