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
 * Upstream decides that with a mapping a model wrote at import time: each
 * field is given a role (`content`, `author`, `conversation_id`, `message_id`).
 * This app has no such mapping, so the fields are recognised by their names —
 * a property that says which conversation a message belongs to, and a property
 * that says which message of the conversation it is. The rule is upstream's; the
 * evidence it is read from is the schema the tenant actually has.
 *
 * Two things live here and nothing else: which strategies the data supports,
 * and how the model's answer is read. The authoring of the answer — the model
 * call, the prompt, the degradation around it — lives in the application
 * layer, and the retrieval each strategy performs lives with the tool.
 */

import {
  RETRIEVAL_STRATEGIES,
  type RetrievalStrategy,
  type StrategyFallback,
} from "@enviria/contracts";
import { isRecord } from "../../shared/json-object";
import type { PropertyTypes } from "./filter-model";

export type { RetrievalStrategy, StrategyFallback };

/**
 * The fields that let a collection be read as a thread of messages.
 *
 * Each is optional on purpose: a collection that names its conversations but
 * not its messages can be read as messages, and not as conversations.
 */
export interface CollectionThread {
  /** The property that says which conversation a message belongs to. */
  readonly conversationId?: string;
  /** The property that says which message of the conversation it is. */
  readonly messageId?: string;
}

/** What the tenant's data can be read as. */
export interface StrategyAvailability {
  /** The strategies the data supports, in the order they are offered. */
  readonly strategies: readonly RetrievalStrategy[];
  /** The thread fields of each collection, by collection name. */
  readonly threads: Readonly<Record<string, CollectionThread>>;
}

/**
 * The strategy a turn falls back to.
 *
 * The document retrieval is the one that always works: any collection can be
 * read as a document, so a turn whose strategy could not be read still
 * retrieves.
 */
export const DEFAULT_STRATEGY: RetrievalStrategy = "document";

/** The words that name a message. */
const MESSAGE_WORDS = ["message", "msg"] as const;

/** The words that name a conversation. */
const CONVERSATION_WORDS = ["conversation", "conv", "thread", "chat", "session", "dialog"] as const;

/** The words that end the name of an identifier. */
const IDENTIFIER_WORDS = ["id", "key", "uuid", "guid"] as const;

/**
 * The strategies the tenant's data supports, and the fields that say so.
 *
 * A strategy is offered only when the data can bear it: the aggregate and the
 * document need a collection and nothing else, a message needs a collection
 * that names its conversations, and a conversation needs one that names its
 * messages as well.
 */
export function availableStrategies(
  propertyTypes: Readonly<Record<string, PropertyTypes>>,
): StrategyAvailability {
  const threads: Record<string, CollectionThread> = {};
  const supported = new Set<RetrievalStrategy>();

  for (const [collection, types] of Object.entries(propertyTypes)) {
    const thread = threadOf(types);
    if (thread === undefined) continue;
    threads[collection] = thread;
    if (thread.conversationId !== undefined) supported.add("message");
    if (thread.conversationId !== undefined && thread.messageId !== undefined) {
      supported.add("conversation");
    }
  }

  if (Object.keys(propertyTypes).length > 0) {
    supported.add("document");
    supported.add("aggregate");
  }

  return {
    strategies: RETRIEVAL_STRATEGIES.filter((strategy) => supported.has(strategy)),
    threads,
  };
}

/**
 * The thread fields of one collection, or none at all.
 *
 * A collection that names neither is not a collection of messages, and saying
 * so is what keeps the message strategy from being offered to a table of
 * orders.
 */
function threadOf(types: PropertyTypes): CollectionThread | undefined {
  let conversationId: string | undefined;
  let messageId: string | undefined;
  for (const name of Object.keys(types)) {
    const kind = identifierKind(name);
    if (kind === "conversation" && conversationId === undefined) conversationId = name;
    if (kind === "message" && messageId === undefined) messageId = name;
  }
  if (conversationId === undefined && messageId === undefined) return undefined;
  return {
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(messageId === undefined ? {} : { messageId }),
  };
}

/**
 * What a property's name says it identifies.
 *
 * The word before the identifier is what decides: `conversation_id` and
 * `chat_id` say which conversation a message belongs to, `message_id` and
 * `msg_id` say which message of the conversation it is, and a property that is
 * merely called `conversation` identifies nothing at all.
 */
function identifierKind(name: string): "conversation" | "message" | undefined {
  const tokens = tokensOf(name);
  if (tokens.length < 2) return undefined;
  const last = tokens[tokens.length - 1];
  const head = tokens[tokens.length - 2];
  if (last === undefined || head === undefined) return undefined;
  if (!(IDENTIFIER_WORDS as readonly string[]).includes(last)) return undefined;
  if ((MESSAGE_WORDS as readonly string[]).includes(head)) return "message";
  if ((CONVERSATION_WORDS as readonly string[]).includes(head)) return "conversation";
  return undefined;
}

/**
 * A property name, as the words it is written in.
 *
 * `conversationId` and `conversation_id` are the same name, so the camel case
 * is split before the name is read.
 */
function tokensOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== "");
}

/** What the strategy is read against. */
export interface RetrievalStrategyContext {
  /** The strategies the tenant's data supports. */
  readonly available: readonly RetrievalStrategy[];
}

/** What came of reading the model's answer. */
export interface RetrievalStrategyOutcome {
  /** The strategy the turn runs. */
  readonly strategy: RetrievalStrategy;
  /** Whether the model's own choice was honoured. */
  readonly authored: boolean;
  /** Why the model's choice was not used. Absent when it was. */
  readonly fallback?: StrategyFallback;
}

/**
 * Read the model's answer as a strategy.
 *
 * The answer is read the way any untrusted answer is read: field by field,
 * with a refusal for every field that does not fit. A strategy the tenant's
 * data cannot bear is refused by name — it is not silently run as something
 * else, because "the answer came from a conversation" and "the answer came
 * from a document" are different claims.
 */
export function readRetrievalStrategy(
  raw: unknown,
  context: RetrievalStrategyContext,
): RetrievalStrategyOutcome {
  const refuse = (reason: StrategyFallback): RetrievalStrategyOutcome => ({
    strategy: defaultStrategy(context.available),
    authored: false,
    fallback: reason,
  });

  if (!isRecord(raw)) return refuse("unreadable");
  const named = raw["strategy"];
  if (typeof named !== "string") return refuse("unreadable");
  if (!isRetrievalStrategy(named)) return refuse("unknownStrategy");
  if (!context.available.includes(named)) return refuse("unavailableStrategy");
  return { strategy: named, authored: true };
}

/** The strategy a refused answer falls back to. */
function defaultStrategy(available: readonly RetrievalStrategy[]): RetrievalStrategy {
  if (available.includes(DEFAULT_STRATEGY)) return DEFAULT_STRATEGY;
  return available[0] ?? DEFAULT_STRATEGY;
}

/** Whether the name is one of this app's strategies. */
function isRetrievalStrategy(value: string): value is RetrievalStrategy {
  return (RETRIEVAL_STRATEGIES as readonly string[]).includes(value);
}
