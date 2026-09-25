/**
 * The four retrieval strategies, as a table.
 *
 * Upstream keeps the same four (`elysia/tools/retrieval/objects.py`) and picks
 * between them per collection. This app picks between them per turn, and the
 * pick is the model's — so the table has to hold all of them, and it has to
 * hold *only* real strategies.
 *
 * The table is a `Record` over the strategy vocabulary rather than a switch, so
 * the set is exhaustive by type: a strategy the contracts declare and the table
 * does not have is a missing-property error, not a branch that quietly falls
 * through to the document retrieval. That is the failure this table exists to
 * prevent — a strategy that is named in the trace and never runs.
 */

import type { RetrievalStrategy } from "../../../../domain/retrieval/retrieval-strategy";
import { aggregateWithSchema } from "./aggregate";
import { conversationRetrieval } from "./conversation-retrieval";
import { documentRetrieval } from "./document-retrieval";
import { messageRetrieval } from "./message-retrieval";
import type { StrategyRunner } from "./tool-contract";

/**
 * The aggregate retrieval — the numbers the database computes.
 *
 * The work is the aggregation the aggregate tool runs, and it is the same work:
 * two aggregations would compute two different sets of numbers, and the reader
 * would be shown one of them while the model was told the other.
 */
const aggregateRetrieval: StrategyRunner = async ({ ctx, schema }) =>
  aggregateWithSchema(ctx, schema);

/** The strategy each kind of retrieval is run by. */
export const strategyTable: Record<RetrievalStrategy, StrategyRunner> = {
  conversation: conversationRetrieval,
  message: messageRetrieval,
  document: documentRetrieval,
  aggregate: aggregateRetrieval,
};
