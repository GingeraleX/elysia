/**
 * Follow-up suggestions: the context they are grounded in.
 *
 * A turn's table fence carries up to 50 full records; fed to the suggestion
 * model raw, it spends the context on rows and invites questions about fields
 * the reader never saw. The fence is digested to one line — source, row count,
 * exact columns — and the contract asks only what those columns can answer.
 */

import { languageInstruction, type Locale } from "../../domain/locales";
import { isRecord } from "../../shared/json-object";

const FENCE = /```display_payload\n([\s\S]*?)```/g;

/**
 * Replace each table fence with a one-line digest. A fence that does not parse
 * to a record list is left as it stands: digesting what cannot be read would
 * drop content the model could still have used.
 */
export function digestTableFences(content: string): string {
  return content.replace(FENCE, (whole, body: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return whole;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.objects)) return whole;
    const first: unknown = parsed.objects[0];
    const columns = isRecord(first) ? Object.keys(first).join(", ") : "";
    const metadata = isRecord(parsed.metadata) ? parsed.metadata : {};
    const source =
      typeof metadata.collection_name === "string" ? metadata.collection_name : "table";
    const rows = parsed.objects.length;
    return `[table: ${source} — ${rows} rows${columns ? `; columns: ${columns}` : ""}]`;
  });
}

const FOLLOW_UP_CONTRACT =
  "You are a helpful assistant. Based on the conversation and available data sources below, " +
  "suggest exactly 3 concise follow-up questions the user might ask next. " +
  "Make the questions specific and useful for a business data assistant. " +
  "When the conversation shows a table digest, ground every question in that table's exact columns and source: " +
  "ask only what those columns can answer, and never invent fields, records or data sources that are not shown. " +
  "Return ONLY a numbered list (1. ... 2. ... 3. ...), no extra text.";

/** The suggestion contract in the reader's language — auxiliary text follows the UI locale. */
export function followUpSystemPrompt(locale: Locale): string {
  return `${FOLLOW_UP_CONTRACT} ${languageInstruction(locale)}`;
}
