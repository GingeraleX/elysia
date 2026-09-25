/**
 * The prompt that asks a model what kind of thing to retrieve.
 *
 * Upstream asks the same question with the display type it writes into the
 * collection's own configuration (`elysia/tools/retrieval/query.py` 627: the
 * display type of each collection decides which retrieval class runs), and it
 * describes the available kinds in `elysia/util/return_types.py` — the words
 * this prompt reuses, because they are the reason the kinds exist.
 *
 * The prompt offers only the kinds the tenant's data can bear. A strategy that
 * is not offered cannot be named, and one that is named anyway is refused by
 * the reader — so a question about a thread is never answered from a table of
 * orders just because the model guessed.
 *
 * The prompt says nothing about how the answer is read. The reader of the
 * answer lives in `domain/retrieval/retrieval-strategy.ts`, and the two agree
 * on one JSON object.
 */

import type { RetrievalStrategy } from "../retrieval/retrieval-strategy";
import type { PromptCollection } from "./query-shape-prompt";

export type { PromptCollection };

/** What the prompt is built from. */
export interface RetrievalStrategyPromptInput {
  /** The question the turn is answering. */
  readonly question: string;
  /** The strategies the tenant's data supports. */
  readonly strategies: readonly RetrievalStrategy[];
  /** The collections the turn may retrieve from. */
  readonly collections: readonly PromptCollection[];
}

/**
 * The prompt, in the two halves a chat completion wants.
 *
 * The system half says what an answer looks like; the user half says what the
 * question is, what it may be answered from and what the data looks like.
 */
export function buildRetrievalStrategyPrompt(input: RetrievalStrategyPromptInput): {
  system: string;
  user: string;
} {
  return { system: STRATEGY_SYSTEM_PROMPT, user: strategyUserPrompt(input) };
}

/**
 * What an answer looks like, and what the kinds mean.
 *
 * The descriptions are upstream's own (`util/return_types.py`): a conversation
 * is the thread with every message of it, a message is the message alone, and a
 * document is text-based information. The aggregation is this app's own fourth
 * kind: the numbers the database computes rather than the records it returns.
 */
const STRATEGY_SYSTEM_PROMPT = `You are choosing how a database should be read to answer one question.

Answer with ONE JSON object and nothing else. No prose, no explanation, no code fence:

{
  "strategy": "conversation" | "message" | "document" | "aggregate"
}

Rules:

- Choose exactly one strategy.
- Only the strategies listed below are available. The data cannot support any other, and a strategy that the data cannot support is never run.
- "conversation": the whole thread a message belongs to — every message of that conversation, in order, with the message that matched marked. For a question about what was said in a conversation, and the surrounding context of it.
- "message": the individual messages, without the conversation around them. For a question about a specific message, and nothing else.
- "document": the records themselves — the text, the articles, the rows. The default when the question is about content rather than about messages or numbers.
- "aggregate": the numbers the database computes over the matching records — a count, a total, an average, a breakdown. For "how many", "what is the total", "what is the average".`;

/**
 * The question, what may answer it, and what the data looks like.
 *
 * The collections are listed with their properties and their types, so the
 * model can tell a collection of messages from a collection of orders.
 */
function strategyUserPrompt(input: RetrievalStrategyPromptInput): string {
  const lines = [
    `Question: ${input.question}`,
    "",
    "Strategies available for this data:",
    ...input.strategies.map((strategy) => `- ${strategy}`),
    "",
    "Collections you may retrieve from:",
  ];
  for (const collection of input.collections) {
    lines.push(`- ${collection.name}`);
    for (const [property, type] of Object.entries(collection.propertyTypes)) {
      lines.push(`    ${property}: ${type}`);
    }
  }
  return lines.join("\n");
}
