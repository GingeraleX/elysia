/**
 * The structured retrieval: the model picks what kind of thing to retrieve, and
 * the retrieval that follows is the one that kind needs.
 *
 * Upstream lets the model choose *what kind of thing* to read
 * (`elysia/tools/retrieval/objects.py`): a message, a conversation, a document or
 * an aggregation. This tool had one generic retriever that fetched a page of
 * rows and showed them as cards, so a question about a conversation was answered
 * from a table of rows and a question about a number was answered from a sample
 * rather than from a measurement.
 *
 * The tool does three things, and each of them belongs to someone else:
 *
 *   - the schema is read from the database, and the strategies the data can
 *     bear are read from it (the domain owns the rule);
 *   - the model is asked which of those strategies to run (the application owns
 *     the call);
 *   - the strategy runs (each strategy owns its own retrieval).
 *
 * The choice is told to the reader twice: in the reasoning entry the strategy
 * says its own name, and in the trace the step carries it — so a reader of a
 * saved turn can tell "the answer came from a conversation" from "the answer
 * came from a document".
 */

import { plog } from "../../../../shared/pipeline-logger";
import { availableStrategies } from "../../../../domain/retrieval/retrieval-strategy";
import { readLiveSchema } from "./live-schema";
import { authorRetrievalStrategy } from "./retrieval-strategy";
import { strategyTable } from "./strategy-table";
import type { ToolHandler } from "./tool-contract";

/** Structured retrieval — the model's choice of what to read, and the reading. */
export const retrieveStructuredTool: ToolHandler = async (ctx) => {
  const {
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    messages: wsMsg,
  } = ctx;

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusRetrieving, error: "" },
  });

  // ── What the data can bear ──────────────────────────────────────────
  // The schema is read once, for this turn: a strategy that the tenant's data
  // cannot support is not offered to the model, and a model that names one
  // anyway is refused by name.
  const schema = await readLiveSchema(ctx.service, ctx.collectionNames);
  const availability = availableStrategies(schema);

  // ── What the model chooses ──────────────────────────────────────────
  const choice = await authorRetrievalStrategy({
    endpoint: ctx.baseEndpoint,
    question: ctx.searchQuery,
    strategies: availability.strategies,
    collections: ctx.collectionNames.map((name) => ({
      name,
      propertyTypes: schema[name] ?? {},
    })),
    ...(ctx.recorder ? { recorder: ctx.recorder } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  plog("RETRIEVAL_STRATEGY", {
    strategy: choice.strategy,
    authored: choice.authored,
    ...(choice.fallback ? { fallback: choice.fallback } : {}),
    offered: availability.strategies,
  });

  // ── The retrieval that runs ─────────────────────────────────────────
  const outcome = await strategyTable[choice.strategy]({ ctx, schema, availability });

  send({
    type: "status",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { text: wsMsg.chat.statusWritingResponse, error: "" },
  });

  return {
    ...outcome,
    strategy: {
      strategy: choice.strategy,
      ...(choice.fallback === undefined ? {} : { fallback: choice.fallback }),
    },
  };
};
