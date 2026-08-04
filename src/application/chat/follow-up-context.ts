/**
 * Follow-up suggestions: the context they are grounded in.
 *
 * A turn's display fence carries full records — up to 50 ERP rows, or document
 * cards with their bodies; fed to the suggestion model raw, it spends the
 * context on content and invites questions about fields the reader never saw.
 * Each fence is digested to one line — a table to its source, row count and
 * exact columns, a document list to its source, record count and titles — and
 * the contract asks only what that line can answer.
 */

import { languageInstruction, type Locale } from "../../domain/locales";
import { isRecord } from "../../shared/json-object";

const FENCE = /```display_payload\n([\s\S]*?)```/g;

/** Titles past this count are summarized: the digest stays one line. */
const DIGEST_TITLES = 10;

/**
 * Replace each display fence with a one-line digest. A fence that does not
 * parse to a record list is left as it stands: digesting what cannot be read
 * would drop content the model could still have used.
 */
export function digestDisplayFences(content: string): string {
  return content.replace(FENCE, (whole, body: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return whole;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.objects)) return whole;
    const metadata = isRecord(parsed.metadata) ? parsed.metadata : {};
    const isDocument = parsed.type === "document";
    const source =
      typeof metadata.collection_name === "string"
        ? metadata.collection_name
        : isDocument
          ? "documents"
          : "table";
    const count = parsed.objects.length;
    if (isDocument) {
      const titles = parsed.objects
        .map((object) => (isRecord(object) && typeof object.title === "string" ? object.title : ""))
        .filter((title) => title !== "");
      const shown = titles.slice(0, DIGEST_TITLES).join("; ");
      const more = titles.length > DIGEST_TITLES ? ` (+${titles.length - DIGEST_TITLES} more)` : "";
      return `[documents: ${source} — ${count} records${shown ? `; titles: ${shown}${more}` : ""}]`;
    }
    const first: unknown = parsed.objects[0];
    const columns = isRecord(first) ? Object.keys(first).join(", ") : "";
    return `[table: ${source} — ${count} rows${columns ? `; columns: ${columns}` : ""}]`;
  });
}

const FOLLOW_UP_CONTRACT =
  "You are a helpful assistant. Based on the conversation and available data sources below, " +
  "suggest exactly 3 concise follow-up items the user might send next. " +
  "Write each item as the user's own next message to the assistant: " +
  "a direct imperative command for an action (no question mark), " +
  "a natural question for information. Match this voice " +
  "(the examples show the voice only — take the content from the conversation):\n" +
  "1. Create a task for the chat file-upload feature.\n" +
  "2. Show me the open leads assigned to me.\n" +
  "3. Which quotations mention the coffee supply?\n" +
  "Make the items specific and useful for a business data assistant. " +
  "When the conversation shows a table or document digest, ground every item in what it lists — " +
  "a table's exact columns, a document digest's titles — and its source: " +
  "ask only what those can answer, and never invent fields, records or data sources that are not shown. " +
  "Return ONLY a numbered list (1. ... 2. ... 3. ...), no extra text.";

/** The suggestion contract in the reader's language — auxiliary text follows the UI locale. */
export function followUpSystemPrompt(locale: Locale): string {
  return `${FOLLOW_UP_CONTRACT} ${languageInstruction(locale)}`;
}
