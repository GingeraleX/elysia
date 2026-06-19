/**
 * Where a scope denial becomes an HTTP answer.
 *
 * `resolveCallerScope` decides who may do what and reports *why* not; the status
 * code and the response body belong here, for the same reason `toHttp` owns the
 * error table: a service must be able to say "not allowed" without knowing
 * whether the caller arrived over HTTP, and a route must not re-derive a
 * different number for the same denial.
 */
import type { ScopeDenial } from "../../application/tenancy/caller-scope";
import { STATUS_BY_CODE } from "./errors";

/** HTTP status for a denial, so every route answers the same way. */
export function denialStatus(denial: ScopeDenial): 401 | 403 {
  return denial === "unauthenticated" ? STATUS_BY_CODE.unauthorized : STATUS_BY_CODE.forbidden;
}

/** The shape every denied route returns, so the client can branch on `error`. */
export function denialResponse(denial: ScopeDenial, message = "Not allowed"): Response {
  return Response.json(
    { error: denial, message },
    { status: denialStatus(denial), headers: { "Cache-Control": "no-store" } },
  );
}
