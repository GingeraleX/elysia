/**
 * The message retrieval — the individual messages, and nothing around them.
 *
 * Upstream's `MessageRetrieval` (`objects.py` 13): the objects the search
 * returned, each of them marked as *not* relevant, because a message on its
 * own is not the answer to a question about a conversation — the conversation
 * around it is what makes it an answer. The frontend's message display shows
 * the messages as they are, so the reader sees exactly what the model read.
 *
 * The search is the keyword one: a message is short, and the words of the
 * question are what say which one.
 */

import type { EnvRecord } from "../../../../domain/brain/environment-context";
import type { ThreadMessage } from "../../../../domain/retrieval/thread-messages";
import { toMessagePayload } from "../payload-builders";
import { nothing, type StrategyRunner } from "./tool-contract";
import { retrievedAs } from "./strategy-reasoning";
import { searchMessages, threadCollections } from "./thread-retrieval";

/** The message retrieval — the messages themselves. */
export const messageRetrieval: StrategyRunner = async ({ ctx, availability }) => {
  const collections = threadCollections(availability, false);
  const found = await searchMessages(ctx.service, collections, ctx.searchQuery);

  const envRecords: EnvRecord[] = found.map(toMessageRecord);

  for (const collection of collections) {
    const objects = found
      .filter((one) => one.collection === collection.name)
      .map((one) => toMessagePayload(one.message));
    if (objects.length === 0) continue;
    ctx.emit({
      type: "result",
      id: `str-${ctx.queryId}-${collection.name}`,
      user_id: ctx.userId,
      conversation_id: ctx.conversationId,
      query_id: ctx.queryId,
      payload: {
        type: "message",
        objects,
        metadata: {
          collection_name: collection.name,
          query_text: ctx.query,
          return_type: "objects",
          output_type: "original",
        },
      },
    });
  }

  return {
    ...nothing(),
    envRecords,
    toolMessage: retrievedAs(ctx.messages, envRecords.length, "message"),
  };
};

/**
 * The record the model reads for a message.
 *
 * The fields the domain reads are written under the names the context builder
 * knows, so the model is shown the message as a message — with its author and
 * its time — rather than as a record with a column called `author`.
 */
export function toMessageRecord(found: {
  readonly message: ThreadMessage;
  readonly record: Record<string, unknown>;
}): EnvRecord {
  return {
    ...found.record,
    content: found.message.content,
    message_author: found.message.author,
    message_timestamp: found.message.timestamp,
    conversation_id: found.message.conversationId,
    message_id: found.message.messageId,
  };
}
