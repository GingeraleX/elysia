/**
 * tool-run.ts — what one tool run produced.
 *
 * Shared by the two ends of a hop: the tool stage produces it, the traversal
 * stage accumulates it across the hops of one turn. One definition, so the
 * producer and the accumulator cannot drift apart.
 */

import type { EnvRecord } from "../../../domain/brain/environment-context";
import type { SystemMessageParts } from "../../../domain/brain/system-message";
import type { WebSearchResult } from "../../../infrastructure/web-search/searxng-service";
import type { ToolFailure } from "@enviria/contracts";

/** What a tool produced. */
export interface ToolRunOutcome {
  /**
   * The text the tool produced — the reasoning of the hop that follows it.
   *
   * It is what the flow view shows on the hop out of the tool, and what the
   * next decision reads as "what the last tool found".
   */
  toolMessage: string;
  /**
   * The prompt the tool contributed to the answer.
   *
   * The parts, not the assembled message: a turn that ran two tools has two
   * contexts, and the answer is written once, over both.
   */
  systemParts: SystemMessageParts;
  /** The records the tool retrieved. */
  envRecords: EnvRecord[];
  /** The pages the tool read. */
  webResults: WebSearchResult[];
  /** Why the web search failed, when it did. */
  webSearchError: string;
  /**
   * An answer the tool wrote itself, streamed verbatim instead of asking the
   * model. Absent when the model writes the answer from the tool's records.
   */
  deterministicAnswer?: string;
}

/**
 * The result of a tool run: what it produced, that it failed, or that it could
 * not run at all.
 *
 * The three are different things, and the walk treats them differently:
 *
 *   - a tool that **produced** something is a hop, and the walk goes on from
 *     where it landed;
 *   - a tool that **failed** ran and came back empty-handed: the error travels
 *     back as a value the router can read, and the walk may try again;
 *   - a tool that **could not run** (no API key for the answering model, say)
 *     ends the turn rather than throwing: the turn already told the reader why.
 */
export type ToolRunResult =
  | ({ completed: true } & ToolRunOutcome)
  | { completed: false; failure?: undefined }
  | { completed: false; failure: ToolFailure };
