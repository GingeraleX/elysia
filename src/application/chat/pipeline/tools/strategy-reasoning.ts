/**
 * The reasoning a retrieval strategy reports.
 *
 * Every strategy says what it retrieved and, in the same breath, *what kind of
 * thing* it retrieved: "the messages that matched" and "the whole conversation
 * they belong to" are different claims, and a reader of the reasoning panel has
 * to be able to tell them apart. So the strategy is named in the reasoning,
 * and it is named in the trace as well.
 *
 * The aggregation says something else — it computed numbers rather than
 * reading records — and it says that in its own words.
 */

import type { Messages } from "../../../../domain/locales/types";
import type { RetrievalStrategy } from "../../../../domain/retrieval/retrieval-strategy";

/**
 * The reasoning of a strategy that retrieved records.
 *
 * The strategy is the strategy's own name: the words are the vocabulary the
 * strategy is chosen in, so the reader sees the same word the trace carries.
 */
export function retrievedAs(
  messages: Messages,
  count: number,
  strategy: RetrievalStrategy,
): string {
  return messages.chat.reasoningRetrievedAs
    .replace("{records}", String(count))
    .replace("{type}", strategy);
}
