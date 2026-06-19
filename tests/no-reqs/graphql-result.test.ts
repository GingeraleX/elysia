/**
 * The GraphQL result boundary.
 *
 * v3 still types the getter as `Promise<{ data: any }>`, so this module is the
 * only place that trusts nothing: it validates the container and coerces fields,
 * which is what lets the service stop asserting row shapes. These tests pin the
 * reject cases, because a coercion that silently accepts the wrong type is
 * indistinguishable from one that works until a value reaches the UI.
 */
import { describe, expect, it } from "bun:test";
import {
  asBoolean,
  asIsoString,
  asMetadata,
  asNumber,
  asRow,
  asString,
  firstRow,
  getRows,
} from "../../src/infrastructure/weaviate/graphql-result";
import { at, defined } from "../support/narrow";

const payload = {
  Get: {
    TenantConfig: [
      {
        uuid: "cfg-1",
        is_default: true,
        config_name: "Default",
        _additional: { id: "weaviate-1" },
      },
      { uuid: "cfg-2", is_default: false },
    ],
  },
};

describe("getRows", () => {
  it("returns the rows of the requested class", () => {
    expect(getRows(payload, "TenantConfig")).toHaveLength(2);
    expect(defined(getRows(payload, "TenantConfig")[0]).uuid).toBe("cfg-1");
  });

  it("returns an empty list for every shape the server can produce instead", () => {
    expect(getRows(undefined, "TenantConfig")).toEqual([]);
    expect(getRows(null, "TenantConfig")).toEqual([]);
    expect(getRows({}, "TenantConfig")).toEqual([]);
    expect(getRows({ Get: null }, "TenantConfig")).toEqual([]);
    expect(getRows({ Get: { TenantConfig: "nope" } }, "TenantConfig")).toEqual([]);
    expect(getRows(payload, "Missing")).toEqual([]);
  });

  it("drops non-object entries instead of handing back nulls", () => {
    const rows = getRows({ Get: { Feedback: [null, 3, "x", { user_id: "u1" }] } }, "Feedback");
    expect(rows).toEqual([{ user_id: "u1" }]);
  });
});

describe("firstRow", () => {
  it("returns the first row, or null", () => {
    expect(firstRow(payload, "TenantConfig")?.uuid).toBe("cfg-1");
    expect(firstRow(payload, "Missing")).toBeNull();
  });
});

describe("field coercions", () => {
  it("reads the declared type", () => {
    const row = at(getRows(payload, "TenantConfig"));
    expect(asString(row, "config_name")).toBe("Default");
    expect(asBoolean(row, "is_default")).toBe(true);
    expect(asNumber({ duration_ms: 12.5 }, "duration_ms")).toBe(12.5);
  });

  it("rejects a value of the wrong type rather than stringifying it", () => {
    // A number arriving where a string was expected (or the reverse) is a schema
    // drift signal; turning it into "42" or 0 would hide it.
    expect(asString({ count: 42 }, "count")).toBeUndefined();
    expect(asNumber({ count: "42" }, "count")).toBeUndefined();
    expect(asBoolean({ flag: "true" }, "flag")).toBeUndefined();
    expect(asNumber({ count: Number.NaN }, "count")).toBeUndefined();
  });

  it("returns undefined for a missing field or row", () => {
    expect(asString({}, "uuid")).toBeUndefined();
    expect(asString(null, "uuid")).toBeUndefined();
    expect(asNumber(null, "feedback")).toBeUndefined();
  });

  it("renders a date property as ISO, whichever transport produced it", () => {
    // GraphQL returns date properties as strings; the v3 collection API
    // deserialises them into Date. String-only coercion dropped the latter.
    const when = new Date("2026-11-04T07:59:02.215Z");
    expect(asIsoString({ created_at: when }, "created_at")).toBe("2026-11-04T07:59:02.215Z");
    expect(asIsoString({ created_at: "2026-11-04T07:59:02.215Z" }, "created_at")).toBe(
      "2026-11-04T07:59:02.215Z",
    );
    expect(asIsoString({ created_at: 12 }, "created_at")).toBeUndefined();
    expect(asIsoString(null, "created_at")).toBeUndefined();
  });
});

describe("asMetadata", () => {
  it("reads the _additional id when the query asked for it", () => {
    expect(asMetadata(at(getRows(payload, "TenantConfig")))).toEqual({ id: "weaviate-1" });
  });

  it("returns undefined when the block is absent or malformed", () => {
    // No second row: the absent block is what the function must tolerate.
    expect(asMetadata(getRows(payload, "TenantConfig")[1] ?? null)).toBeUndefined();
    expect(asMetadata({ _additional: { id: 7 } })).toBeUndefined();
    expect(asMetadata(null)).toBeUndefined();
  });
});

describe("asRow", () => {
  it("accepts objects only", () => {
    expect(asRow({ a: 1 })).toEqual({ a: 1 });
    expect(asRow([1, 2])).toBeNull();
    expect(asRow("x")).toBeNull();
  });
});
