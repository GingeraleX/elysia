/**
 * The retrieval strategies — what kind of thing a turn retrieves.
 *
 * Upstream's answer to the same question (`elysia/util/return_types.py`): a
 * collection can be read as a conversation, as a message or as a document, and
 * a kind the collection's data cannot support is not offered at all. The rule
 * upstream states is explicit — a conversation needs a field that identifies
 * which conversation each message belongs to *and* a field that identifies each
 * message within the conversation, while a message needs only the first.
 *
 * These cases pin that rule against the schema the tenant actually has, and
 * pin the reading of the model's answer: a strategy the data cannot support is
 * refused by name, and the turn falls back to the retrieval that always works.
 */
import { describe, expect, it } from "bun:test";
import {
  availableStrategies,
  readRetrievalStrategy,
  type RetrievalStrategyContext,
} from "../../src/domain/retrieval/retrieval-strategy";
import type { PropertyTypes } from "../../src/domain/retrieval/filter-model";

/** A collection of messages: a thread of them, each with an author. */
const MESSAGES: PropertyTypes = {
  content: "text",
  author: "text",
  timestamp: "date",
  conversation_id: "text",
  message_id: "int",
};

/** A collection that says nothing about conversations. */
const ORDERS: PropertyTypes = { primary_value: "number", status: "text" };

describe("the strategies the tenant's data supports", () => {
  it("offers the document and the aggregate strategies for any collection", () => {
    const availability = availableStrategies({ Orders: ORDERS });

    expect(availability.strategies).toContain("document");
    expect(availability.strategies).toContain("aggregate");
  });

  it("offers the message strategy when a collection names its conversations", () => {
    const availability = availableStrategies({ Messages: MESSAGES });

    expect(availability.strategies).toContain("message");
  });

  it("offers the conversation strategy when a collection names its messages too", () => {
    const availability = availableStrategies({ Messages: MESSAGES });

    expect(availability.strategies).toContain("conversation");
  });

  it("offers neither thread strategy when a collection names no conversation", () => {
    const availability = availableStrategies({ Orders: ORDERS });

    expect(availability.strategies).not.toContain("message");
    expect(availability.strategies).not.toContain("conversation");
  });

  it("offers the message strategy but not the conversation one when only the conversation is named", () => {
    const availability = availableStrategies({
      Messages: { content: "text", conversation_id: "text" },
    });

    expect(availability.strategies).toContain("message");
    expect(availability.strategies).not.toContain("conversation");
  });

  it("offers nothing when the tenant has no collection", () => {
    const availability = availableStrategies({});

    expect(availability.strategies).toEqual([]);
  });

  it("names the fields that identify the conversation and the message", () => {
    const availability = availableStrategies({ Messages: MESSAGES });

    expect(availability.threads["Messages"]).toEqual({
      conversationId: "conversation_id",
      messageId: "message_id",
    });
  });

  it("recognises the same fields under another spelling", () => {
    const availability = availableStrategies({
      Messages: { body: "text", chat_id: "text", msg_id: "int" },
    });

    expect(availability.threads["Messages"]).toEqual({
      conversationId: "chat_id",
      messageId: "msg_id",
    });
  });

  it("does not mistake a message id for a conversation id", () => {
    const availability = availableStrategies({
      Messages: { body: "text", message_id: "int" },
    });

    expect(availability.threads["Messages"]?.conversationId).toBeUndefined();
    expect(availability.threads["Messages"]?.messageId).toBe("message_id");
  });

  it("does not mistake a content field for an identifier", () => {
    const availability = availableStrategies({
      Messages: { content: "text", conversation: "text", message: "text" },
    });

    expect(availability.threads["Messages"]).toBeUndefined();
  });
});

describe("the strategy the model names", () => {
  const context: RetrievalStrategyContext = {
    available: ["document", "aggregate", "message", "conversation"],
  };

  it("is used when it fits", () => {
    const outcome = readRetrievalStrategy({ strategy: "conversation" }, context);

    expect(outcome.strategy).toBe("conversation");
    expect(outcome.authored).toBe(true);
    expect(outcome.fallback).toBeUndefined();
  });

  it("is refused when the data cannot support it", () => {
    const outcome = readRetrievalStrategy(
      { strategy: "conversation" },
      {
        available: ["document", "aggregate"],
      },
    );

    expect(outcome.strategy).toBe("document");
    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unavailableStrategy");
  });

  it("is refused when it is not a strategy this app has", () => {
    const outcome = readRetrievalStrategy({ strategy: "ticket" }, context);

    expect(outcome.strategy).toBe("document");
    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unknownStrategy");
  });

  it("is refused when the answer is not a strategy at all", () => {
    const outcome = readRetrievalStrategy("conversation", context);

    expect(outcome.strategy).toBe("document");
    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unreadable");
  });

  it("falls back to the retrieval that always works", () => {
    const outcome = readRetrievalStrategy({ strategy: "message" }, { available: [] });

    expect(outcome.strategy).toBe("document");
    expect(outcome.authored).toBe(false);
  });
});
