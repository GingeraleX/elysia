/**
 * The conversation retrieval — the whole thread a message belongs to.
 *
 * Upstream's `ConversationRetrieval` (`objects.py` 41): the messages that
 * matched are found first, and then every message of the conversation they
 * belong to is fetched, because a message taken out of its thread is a quote
 * and not an answer. The message that matched is marked, so the reader is
 * pointed at it inside the thread.
 *
 * The thread is fetched with the filter language this app already has: the
 * conversation id the search found is compared with the property that holds
 * it, so a thread is fetched by the same compiler that fetches everything
 * else. A property that cannot be compared — a list of conversations, a
 * property the schema does not have — leaves the thread as the messages that
 * were found, rather than a thread that fetched every record.
 *
 * The order is upstream's own: the messages of a thread are sorted by their
 * message id, numerically when the ids are numbers and as text when they are
 * not.
 */

import { plog } from "../../../../shared/pipeline-logger";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import { compileFilters } from "../../../../domain/retrieval/filter-compiler";
import type { PropertyTypes } from "../../../../domain/retrieval/filter-model";
import {
  conversationFilterFor,
  groupByConversation,
  markRelevant,
  orderMessages,
  readMessage,
  type ThreadMessage,
} from "../../../../domain/retrieval/thread-messages";
import type { ChatTurnService } from "../../chat-turn-port";
import { toMessagePayload } from "../payload-builders";
import { nothing, type StrategyRunner } from "./tool-contract";
import { retrievedAs } from "./strategy-reasoning";
import { searchMessages, threadCollections, type FoundMessage } from "./thread-retrieval";

/**
 * How many messages a thread may hold.
 *
 * A thread is read whole, so the limit is generous: a conversation of two
 * hundred messages is still one conversation, and a thread cut in half is a
 * thread with a gap in it.
 */
const THREAD_LIMIT = 200;

/** The conversation retrieval — the thread around the messages that matched. */
export const conversationRetrieval: StrategyRunner = async ({ ctx, schema, availability }) => {
  const collections = threadCollections(availability, true);
  const found = await searchMessages(ctx.service, collections, ctx.searchQuery);

  const envRecords: EnvRecord[] = [];

  for (const collection of collections) {
    const hits = found.filter((one) => one.collection === collection.name);
    const objects: Record<string, unknown>[] = [];

    for (const group of groupByConversation(hits.map((one) => one.message))) {
      const hit = hits.find((one) => one.message.conversationId === group.conversationId);
      if (hit === undefined) continue;
      const thread = await fetchThread(
        ctx.service,
        collection.name,
        hit,
        schema[collection.name] ?? {},
      );
      const messages = markRelevant(orderMessages(thread), group.relevantMessageId);
      objects.push({
        conversation_id: group.conversationId,
        messages: messages.map((message) => toMessagePayload(message)),
      });
      envRecords.push(toConversationRecord(group.conversationId, messages));
    }

    if (objects.length === 0) continue;
    ctx.emit({
      type: "result",
      id: `str-${ctx.queryId}-${collection.name}`,
      user_id: ctx.userId,
      conversation_id: ctx.conversationId,
      query_id: ctx.queryId,
      payload: {
        type: "conversation",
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
    toolMessage: retrievedAs(ctx.messages, envRecords.length, "conversation"),
  };
};

/**
 * Every message of the conversation a message belongs to.
 *
 * The thread is fetched with a filter on the conversation itself, compiled
 * against the collection's own schema — one filter language in one app. A
 * filter that cannot be built, or a fetch that fails, leaves the thread as the
 * message that was found: a partial thread is a thread, and a thread that
 * fetched every record would be a lie.
 */
async function fetchThread(
  service: ChatTurnService,
  collection: string,
  hit: FoundMessage,
  propertyTypes: PropertyTypes,
): Promise<ThreadMessage[]> {
  const conversationField = hit.fields.conversationId;
  if (conversationField === undefined) return [hit.message];
  const propertyType = propertyTypes[conversationField];
  if (propertyType === undefined) return [hit.message];

  const node = conversationFilterFor(hit.record, hit.fields, propertyType);
  if (node === null) return [hit.message];
  const compiled = compileFilters([node], propertyTypes);
  if (!compiled.ok || compiled.filter === null) {
    plog(
      "RAG_RETRIEVE_ERROR",
      {
        tool: "retrieve_structured",
        collection,
        error: compiled.ok ? "uncomparableConversation" : compiled.error.kind,
      },
      "warn",
    );
    return [hit.message];
  }

  try {
    const { items } = await service.searchCollection({
      collection_name: collection,
      mode: "filterOnly",
      query: "",
      limit: THREAD_LIMIT,
      filter: compiled.filter,
    });
    return items.map((item) => readMessage(item as Record<string, unknown>, hit.fields));
  } catch (e) {
    plog(
      "RAG_RETRIEVE_ERROR",
      { tool: "retrieve_structured", collection, error: (e as Error).message },
      "error",
    );
    return [hit.message];
  }
}

/**
 * The record the model reads for a conversation.
 *
 * The fields are the ones the context builder knows: the conversation and its
 * messages, so the model is shown the thread as a thread rather than as a
 * record with a column called `conversation_id`.
 */
export function toConversationRecord(
  conversationId: string,
  messages: readonly ThreadMessage[],
): EnvRecord {
  return {
    conversation_id: conversationId,
    conversation_messages: messages.map((message) => ({
      author: message.author,
      content: message.content,
      timestamp: message.timestamp,
      relevant: message.relevant,
    })),
    content: transcriptOf(messages),
  };
}

/**
 * The thread as text.
 *
 * The messages in the order they were written, one per line. It is the same
 * thread the card shows, so the model reads what the reader is shown.
 */
function transcriptOf(messages: readonly ThreadMessage[]): string {
  return messages
    .map((message) => `${message.author}: ${message.content}`)
    .join("\n")
    .slice(0, 4000);
}
