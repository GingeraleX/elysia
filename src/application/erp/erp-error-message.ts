import { SafeErpError } from "../../domain/erp/erp-error";
import type { Messages } from "../../domain/locales/types";

/**
 * The reader's-language words for an adapter failure, or null when the error is
 * not the adapter's safe vocabulary.
 *
 * The adapter throws a fixed set of machine codes with English log messages;
 * the tool boundary translates the code so the failure banner, the trace and
 * the model's failure section all read in the reader's language. Anything else
 * (an abort, a planner fault) is left untouched for the caller to handle.
 */
export function erpErrorText(error: unknown, messages: Messages): string | null {
  return error instanceof SafeErpError ? messages.chat.erpErrors[error.code] : null;
}
