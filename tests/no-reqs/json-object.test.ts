import { describe, expect, it } from "bun:test";
import { asJsonObject } from "../../src/presentation/http/json-object";

/**
 * The predicate exists because a TypeBox `Record` schema does not reject a
 * non-object body — Elysia reshapes it to fit (`["summary"]` becomes
 * `{ "0": "summary" }`, `42` becomes `{}`). A route that then wrote that value
 * as metadata would store nonsense and answer 200.
 */
describe("asJsonObject", () => {
  it("returns the entries of a JSON object", () => {
    expect(asJsonObject({ summary: "s", fields: { a: 1 } })).toEqual({
      summary: "s",
      fields: { a: 1 },
    });
  });

  it("refuses an array instead of reshaping it into index keys", () => {
    expect(asJsonObject(["summary"])).toBeNull();
    expect(asJsonObject([])).toBeNull();
  });

  it("refuses scalars, null and undefined", () => {
    for (const value of [42, "x", true, null, undefined]) {
      expect(asJsonObject(value)).toBeNull();
    }
  });
});
