/**
 * One place that decides what an error means over HTTP.
 *
 * Routes should not choose a number: they raise a typed error (or let a service
 * raise one) and `toHttp()` maps it. The table below is the whole policy, so a
 * new failure mode is added once instead of at every call site.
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

export const STATUS_BY_CODE = {
  invalid_input: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
} as const satisfies Record<ErrorCode, number>;

/** Success statuses, so handlers do not spell 200/201 either. */
export const SUCCESS_STATUS = { ok: 200, created: 201 } as const;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    options: { details?: unknown; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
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

export interface HttpFailure {
  status: number;
  body: { error: ErrorCode; message: string; details?: unknown };
}

/**
 * Map anything thrown to a response shape. Unknown values become a 500 with a
 * generic message: an internal failure must not leak its text to the client.
 */
export function toHttp(error: unknown): HttpFailure {
  if (isAppError(error)) {
    return {
      status: error.status,
      body: {
        error: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return {
    status: STATUS_BY_CODE.internal,
    body: { error: "internal", message: "Internal error" },
  };
}

/** Elysia helper: apply the mapped status and return the mapped body. */
export function fail(error: unknown, set: { status?: number | string }): HttpFailure["body"] {
  const mapped = toHttp(error);
  set.status = mapped.status;
  return mapped.body;
}
