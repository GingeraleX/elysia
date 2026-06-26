/**
 * The safe vocabulary of an ERP adapter failure.
 *
 * The adapter speaks a fixed set of machine codes, never a remote traceback or
 * a credential. The English `message` is for logs; the `code` is what the
 * reader-facing layer translates, so a denial reads in the reader's language
 * instead of leaking the adapter's English into a localized banner.
 */
export type ErpErrorCode =
  | "invalid_query"
  | "invalid_response"
  | "invalid_connection"
  | "endpoint_denied"
  | "request_failed"
  | "request_timed_out"
  | "redirect_refused"
  | "access_denied"
  | "response_too_large"
  | "company_scope_denied"
  | "writes_not_enabled"
  | "cancelled";

export class SafeErpError extends Error {
  constructor(
    readonly code: ErpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ErpError";
  }
}
