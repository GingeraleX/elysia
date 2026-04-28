/**
 * One place that decides what an error means over HTTP.
 *
 * Routes should not choose a number: they raise a typed error from
 * `domain/errors.ts` (or let a service raise one) and `toHttp()` maps it. The
 * table below is the whole policy, so a new failure mode is added once instead of
 * at every call site.
 *
 * The code itself lives in the domain, not here: a service has to be able to say
 * "not found" without importing the delivery layer. `AppError` therefore carries
 * only a code, and the status is derived in `toHttp`.
 */
import { type ErrorCode, isAppError } from "../../domain/errors";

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
      status: STATUS_BY_CODE[error.code],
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
