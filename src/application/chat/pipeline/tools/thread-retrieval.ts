/**
 * The search the thread strategies run.
 *
 * Both of them look for messages, and both look for them in the *words* of the
 * question: a message is a short piece of text that says what somebody wrote,
 * and the words of the question are what say which one. The document retrieval
 * asks the same question of the meaning as well as the words, because a
 * document is long and its subject is not always in its title — but a message
 * is short, and its subject is what it says.
 *
 * The collections a thread strategy searches are the ones the schema says can
 * be read as a thread. A collection that names no conversation cannot produce a
 * message, so it is not searched at all: a hit from it would be a record with
 * no conversation, which is not a message.
 */

import { plog } from "../../../../shared/pipeline-logger";
import { DEFAULT_QUERY_LIMIT } from "../../../../domain/retrieval/query-shape";
import type {
  CollectionThread,
  StrategyAvailability,
} from "../../../../domain/retrieval/retrieval-strategy";
import { readMessage, type ThreadMessage } from "../../../../domain/retrieval/thread-messages";
import type { ChatTurnService } from "../../chat-turn-port";

/** One collection a thread strategy may search. */
export interface ThreadCollection {
  /** The collection, under the name the reader knows it by. */
  readonly name: string;
  /** The fields that read the collection as a thread. */
  readonly fields: CollectionThread;
}

/**
 * The collections a thread strategy may search.
 *
 * A message needs the field that says which conversation a message belongs to;
 * a conversation needs that field and the one that says which message of the
 * conversation it is.
 */
export function threadCollections(
  availability: StrategyAvailability,
  needsMessageId: boolean,
): ThreadCollection[] {
  const collections: ThreadCollection[] = [];
  for (const [name, fields] of Object.entries(availability.threads)) {
    if (fields.conversationId === undefined) continue;
    if (needsMessageId && fields.messageId === undefined) continue;
    collections.push({ name, fields });
  }
  return collections;
}

/** One message that was found. */
export interface FoundMessage {
  /** The collection the message came from. */
  readonly collection: string;
  /** The fields that read the collection as a thread. */
  readonly fields: CollectionThread;
  /** The message, as the reader is shown it. */
  readonly message: ThreadMessage;
  /** The record itself, for the model to read and for the thread to be fetched by. */
  readonly record: Record<string, unknown>;
}

/**
 * The messages the question found.
 *
 * The search is the keyword one, and it asks for as many messages as the turn
 * has always asked for: a message that ranks eleventh is still the message
 * that answered.
 */
export async function searchMessages(
  service: ChatTurnService,
  collections: readonly ThreadCollection[],
  query: string,
  limit: number = DEFAULT_QUERY_LIMIT,
): Promise<FoundMessage[]> {
  const found: FoundMessage[] = [];
  for (const collection of collections) {
    try {
      const { items } = await service.searchCollection({
        collection_name: collection.name,
        mode: "keyword",
        query,
        limit,
      });
      for (const item of items) {
        const record = item as Record<string, unknown>;
        found.push({
          collection: collection.name,
          fields: collection.fields,
          message: readMessage(record, collection.fields),
          record,
        });
      }
    } catch (e) {
      plog(
        "RAG_RETRIEVE_ERROR",
        {
          tool: "retrieve_structured",
          collection: collection.name,
          error: (e as Error).message,
        },
        "error",
      );
    }
  }
  return found;
}
