import type { Messages } from "../locales";
import type { ErpWriteQuery } from "./erp-writer";

/**
 * The proposal's summary, built from the query in the reader's language.
 *
 * The author model used to write this line itself, and wrote it in whatever
 * language it pleased — English in an Italian session. A summary is a label for
 * a decision, not prose: it is derived here from method, model and vals, so the
 * card reads the same in every session and the model cannot smuggle a claim
 * ("record created") into a proposal that has not run.
 */
export function erpWriteSummary(query: ErpWriteQuery, messages: Messages): string {
  if (query.method === "create") {
    if (query.records.length > 1) {
      return messages.chat.erpSummaryCreateMany
        .replace("{count}", String(query.records.length))
        .replace("{model}", query.model);
    }
    const record = query.records[0] ?? {};
    const name = record.name;
    return typeof name === "string"
      ? messages.chat.erpSummaryCreateNamed.replace("{model}", query.model).replace("{name}", name)
      : messages.chat.erpSummaryCreate.replace("{model}", query.model);
  }
  if (query.ids.length > 1) {
    return messages.chat.erpSummaryUpdateMany
      .replace("{count}", String(query.ids.length))
      .replace("{model}", query.model)
      .replace("{fields}", Object.keys(query.vals).join(", "));
  }
  return messages.chat.erpSummaryUpdate
    .replace("{model}", query.model)
    .replace("{ids}", query.ids.map((id) => `#${id}`).join(", "))
    .replace("{fields}", Object.keys(query.vals).join(", "));
}

/** The reverse proposal's summary: the original's, under a localized prefix. */
export function erpUndoSummary(original: string, messages: Messages): string {
  return messages.chat.erpSummaryUndo.replace("{summary}", original);
}
