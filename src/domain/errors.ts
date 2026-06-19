/**
 * What went wrong, expressed without reference to a transport.
 *
 * A service raises one of these; nothing here knows that an HTTP client exists.
 * The code is the whole contract — `presentation/http/errors.ts` owns the table
 * that turns a code into a status, so a service can name a failure without
 * importing the delivery layer.
 */

export type ErrorCode =
  | "invalid_input"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "internal";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    options: { details?: unknown; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.details = options.details;
  }
}

export const invalidInput = (message: string, details?: unknown): AppError =>
  new AppError("invalid_input", message, { details });
export const unauthorized = (message = "Authentication required"): AppError =>
  new AppError("unauthorized", message);
export const forbidden = (message = "Not allowed"): AppError => new AppError("forbidden", message);
export const notFound = (message = "Not found"): AppError => new AppError("not_found", message);
export const conflict = (message: string): AppError => new AppError("conflict", message);
export const unavailable = (message: string, cause?: unknown): AppError =>
  new AppError("unavailable", message, { cause });

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
