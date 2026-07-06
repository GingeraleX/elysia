/**
 * The messages of a thread — how a record is read as a message, and how the
 * messages of a conversation are put in order.
 *
 * Upstream reads a collection of messages through a mapping a model wrote at
 * import time: `content`, `author`, `timestamp`, `conversation_id` and
 * `message_id` (`util/return_types.py` 100). This app has no such mapping, so
 * a record is read as a message through the fields the domain has always read
 * — the body, the author and the time — and through the two fields that
 * identify the thread, whose names the schema says.
 *
 * Upstream's own rule for the order of a thread is kept: the messages are
 * sorted by their message id, numerically when the ids are numbers and as
 * strings when they are not (`objects.py` 116).
 *
 * The module is pure: it reads records and orders messages, and asks the
 * database for nothing. The search and the fetch of a thread live with the
 * tool that runs them.
 */

import type { PropertyDataType } from "@enviria/contracts";
import { recordContent } from "../brain/environment-context";
import { asText } from "../../shared/text";
import type { FilterNode, PropertyClause } from "./filter-model";
import type { CollectionThread } from "./retrieval-strategy";

/** One message, as the reader is shown it. */
export interface ThreadMessage {
  /** The conversation the message belongs to. */
  readonly conversationId: string;
  /** The message within its conversation. */
  readonly messageId: string;
  /** Who wrote it. */
  readonly author: string;
  /** What it says. */
  readonly content: string;
  /** When it was written. */
  readonly timestamp: string;
  /** Whether this is the message that answered the question. */
  readonly relevant: boolean;
}

/** One conversation, with the messages that were found in it. */
export interface ConversationGroup {
  /** The conversation the messages belong to. */
  readonly conversationId: string;
  /** The message that answered the question, within the conversation. */
  readonly relevantMessageId: string;
}

/**
 * Read a record as a message.
 *
 * A record that names no conversation is still a message — it simply cannot be
 * placed in a thread — so the conversation and the message id are empty rather
 * than absent, and the caller decides what an empty one means.
 */
export function readMessage(
  record: Record<string, unknown>,
  fields: CollectionThread,
): ThreadMessage {
  return {
    conversationId: textOf(record, fields.conversationId),
    messageId: textOf(record, fields.messageId),
    author: messageAuthor(record),
    content: recordContent(record),
    timestamp: messageTimestamp(record),
    relevant: false,
  };
}

/**
 * The conversations the messages belong to, one entry each.
 *
 * Upstream groups the hits by their conversation and keeps the first hit of
 * each (`objects.py` 121): a thread is one thing, and the message that
 * matched it is the one that is marked.
 */
export function groupByConversation(messages: readonly ThreadMessage[]): ConversationGroup[] {
  const groups: ConversationGroup[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.conversationId === "" || seen.has(message.conversationId)) continue;
    seen.add(message.conversationId);
    groups.push({
      conversationId: message.conversationId,
      relevantMessageId: message.messageId,
    });
  }
  return groups;
}

/**
 * The messages of a conversation, in the order they were written.
 *
 * Numeric ids first, in numeric order; ids that are not numbers after them, in
 * the order the text says — upstream's own rule, so a thread reads the same
 * way here as it does there.
 */
export function orderMessages(messages: readonly ThreadMessage[]): ThreadMessage[] {
  return [...messages].sort((left, right) => compareMessageIds(left.messageId, right.messageId));
}

/**
 * Mark the message that answered the question.
 *
 * A thread whose message ids are all different marks exactly one; a thread
 * that carries the same id twice marks both, because the reader cannot tell
 * them apart and neither can the database.
 */
export function markRelevant(
  messages: readonly ThreadMessage[],
  messageId: string,
): ThreadMessage[] {
  if (messageId === "") return [...messages];
  return messages.map((message) =>
    message.messageId === messageId ? { ...message, relevant: true } : message,
  );
}

/**
 * The filter that asks the database for the records of one conversation.
 *
 * The filter is a node of the filter language, so the thread is fetched with
 * the same compiler the search uses — one filter language in one app. The
 * value is the one the record carried, so it fits the property by
 * construction; a property that cannot be compared with an equality is
 * refused, because a thread that fetched every record would be a lie.
 */
export function conversationFilter(
  property: string,
  propertyType: PropertyDataType,
  value: unknown,
): FilterNode | null {
  const kind = filterKindOf(propertyType);
  if (kind === null) return null;
  if (kind === "text" && typeof value !== "string") return null;
  if ((kind === "integer" || kind === "number") && typeof value !== "number") return null;
  return { kind, propertyName: property, operator: "=", value };
}

/**
 * The filter that asks for the conversation a record belongs to.
 *
 * The value is read from the record rather than from the message that was
 * projected from it: the filter compares the property with the value the
 * database holds, and a number that was written as text is not that value.
 */
export function conversationFilterFor(
  record: Record<string, unknown>,
  fields: CollectionThread,
  propertyType: PropertyDataType,
): FilterNode | null {
  if (fields.conversationId === undefined) return null;
  return conversationFilter(fields.conversationId, propertyType, record[fields.conversationId]);
}

/** The kind of filter that compares a property of this type. */
function filterKindOf(propertyType: PropertyDataType): PropertyClause["kind"] | null {
  switch (propertyType) {
    case "text":
      return "text";
    case "int":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    default:
      return null;
  }
}

/** The value of a named property, as text. */
function textOf(record: Record<string, unknown>, property: string | undefined): string {
  if (property === undefined) return "";
  return asText(record[property]);
}

/** Who wrote the message. */
function messageAuthor(record: Record<string, unknown>): string {
  return asText(
    record["author"] ??
      record["message_author"] ??
      record["ticket_author"] ??
      record["created_by"] ??
      record["owner"] ??
      record["user"],
  );
}

/** When the message was written. */
function messageTimestamp(record: Record<string, unknown>): string {
  return asText(
    record["timestamp"] ??
      record["message_timestamp"] ??
      record["created_at"] ??
      record["primary_date"] ??
      record["date"],
  );
}

/**
 * Two message ids, in the order a thread is read in.
 *
 * Numeric ids come first and are compared as numbers; ids that are not numbers
 * follow, compared as text. An id that reads as a number and one that does
 * not are never equal, so the order between them is fixed.
 */
function compareMessageIds(left: string, right: string): number {
  const leftNumber = numericId(left);
  const rightNumber = numericId(right);
  if (leftNumber !== null && rightNumber !== null) return leftNumber - rightNumber;
  if (leftNumber !== null) return -1;
  if (rightNumber !== null) return 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** The id as a number, or null when it is not one. */
function numericId(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
