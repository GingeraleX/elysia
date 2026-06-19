import { describe, expect, it } from "bun:test";
import { AppError, forbidden, isAppError, notFound, unauthorized } from "../../src/domain/errors";
import { STATUS_BY_CODE, fail, toHttp } from "../../src/presentation/http/errors";

describe("typed error to HTTP mapping", () => {
  it("maps every code to a status", () => {
    expect(toHttp(unauthorized()).status).toBe(401);
    expect(toHttp(forbidden()).status).toBe(403);
    expect(toHttp(notFound()).status).toBe(404);
    expect(STATUS_BY_CODE.internal).toBe(500);
  });

  it("keeps the code and message of a typed error", () => {
    const mapped = toHttp(notFound("collection missing"));
    expect(mapped.body).toEqual({ error: "not_found", message: "collection missing" });
  });

  it("carries details when provided", () => {
    const mapped = toHttp(new AppError("invalid_input", "bad", { details: { field: "email" } }));
    expect(mapped.status).toBe(400);
    expect(mapped.body.details).toEqual({ field: "email" });
  });

  it("never leaks the text of an untyped failure", () => {
    const mapped = toHttp(new Error("pg: password authentication failed"));
    expect(mapped.status).toBe(500);
    expect(mapped.body.message).toBe("Internal error");
  });

  it("applies the status through the Elysia helper", () => {
    const set: { status?: number | string } = {};
    const body = fail(unauthorized("no token"), set);
    expect(set.status).toBe(401);
    expect(body.error).toBe("unauthorized");
  });

  it("narrows with isAppError", () => {
    expect(isAppError(new AppError("conflict", "x"))).toBe(true);
    expect(isAppError("nope")).toBe(false);
  });
});
