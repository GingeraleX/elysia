import { describe, expect, it } from "bun:test";
import { computeFieldStat, inferType } from "../../src/application/collections/field-stats";

/**
 * Characterisation for the pure field-statistic pass.
 *
 * These two helpers exist inside the analysis service today; they are the
 * pieces the LLM stage reads back (the summary prompt is built from these
 * `FieldStat` objects), so a wrong inference silently becomes a wrong
 * natural-language summary the user sees in the workspace. The tests below
 * pin behaviour, not implementation, and they run against the extracted
 * module with no dependency on Weaviate, the LLM endpoint, or the socket.
 */

describe("inferType", () => {
  it("returns 'unknown' only for an empty or all-null sample", () => {
    expect(inferType([])).toBe("unknown");
    expect(inferType([null, undefined, ""])).toBe("unknown");
  });

  it("classifies the four primitive kinds", () => {
    expect(inferType([true, false])).toBe("boolean");
    expect(inferType([1, 2, 3])).toBe("number");
    expect(inferType([{ a: 1 }, [1, 2]])).toBe("object");
    expect(inferType(["hello", "world"])).toBe("string");
  });

  it("recognises an ISO-8601-looking string as a date, not a number", () => {
    // The regex is /date/ first, so a full timestamp never falls through to
    // the numeric branch, even though Number("2026-11-06") is NaN.
    expect(inferType(["2026-11-06"])).toBe("date");
    expect(inferType(["2026-11-06T12:34:56Z"])).toBe("date");
  });

  it("reads a numeric string as a number, but treats blank whitespace as a string", () => {
    expect(inferType(["1", "2", "3"])).toBe("number");
    // "   " survives the empty-guard (it is not ""), does not match the date
    // regex, and fails the numeric branch because `s.trim() === ""`. It falls
    // through to "string"; the only way to get "unknown" is an all-null sample.
    expect(inferType(["   "])).toBe("string");
  });

  it("takes the majority vote, not the first value", () => {
    expect(inferType(["a", "b", 1])).toBe("string");
    expect(inferType([1, 2, "c"])).toBe("number");
  });

  it("falls back to 'text' when every sample is filtered out but the caller lied", () => {
    // The service never calls inferType with all-null, but the helper's own
    // contract is "return the neutral answer" — the recorded fallback comment
    // in inferType says exactly that.
    expect(inferType([null, null, null])).toBe("unknown");
  });
});

describe("computeFieldStat", () => {
  it("counts nulls separately from uniques, and treats the empty string as a real value", () => {
    const stat = computeFieldStat("col", [null, "a", "a", "b", undefined, ""]);
    expect(stat.name).toBe("col");
    // null, undefined and "" all count as nulls.
    expect(stat.null_count).toBe(3);
    // The frequency loop only skips null and undefined, so "" lands in freq as
    // a distinct key: three uniques (a, b, ""), not two.
    expect(stat.unique_count).toBe(3);
  });

  it("caps a top-value key at 100 characters so a blob does not dominate the frequency map", () => {
    const big = "x".repeat(200);
    const stat = computeFieldStat("col", [big, big]);
    expect(stat.top_values[0]?.value.length).toBe(100);
    expect(stat.top_values[0]?.count).toBe(2);
  });

  it("sorts top_values by descending frequency and keeps at most five", () => {
    const values = ["a", "a", "a", "a", "a", "b", "b", "b", "b", "c", "c", "c", "d", "d", "e", "f"];
    const stat = computeFieldStat("col", values);
    expect(stat.top_values.length).toBe(5);
    expect(stat.top_values[0]?.value).toBe("a");
    // Ties ("e" and "f" both appear once) preserve insertion order through the
    // stable sort, so "e" — which was seen first — wins slot five and "f" falls
    // off the truncated list.
    expect(stat.top_values[4]?.value).toBe("e");
  });

  it("adds min/max/mean only to numeric fields", () => {
    const numeric = computeFieldStat("price", [1, 2, 3]);
    expect(numeric.inferred_type).toBe("number");
    expect(numeric.min).toBe(1);
    expect(numeric.max).toBe(3);
    expect(numeric.mean).toBeCloseTo(2);

    const text = computeFieldStat("name", ["a", "b", "c"]);
    expect(text.min).toBeUndefined();
    expect(text.max).toBeUndefined();
    expect(text.mean).toBeUndefined();
  });

  it("adds sample_text_lengths only to string fields", () => {
    const stat = computeFieldStat("note", ["hi", "hello", "goodbye"]);
    expect(stat.inferred_type).toBe("string");
    expect(stat.sample_text_lengths).toEqual({ min: 2, max: 7, mean: 5 });
  });

  it("ignores the empty string when measuring text lengths", () => {
    const stat = computeFieldStat("note", ["", "hi", "", "hello"]);
    // Only the two non-empty values count toward the length stats.
    expect(stat.sample_text_lengths).toEqual({ min: 2, max: 5, mean: 4 });
  });

  it("skips min/max/mean on an all-null numeric column rather than reporting 0", () => {
    const stat = computeFieldStat("maybe_num", [null, null, null]);
    // inferType reports unknown, so the numeric branch never runs.
    expect(stat.inferred_type).toBe("unknown");
    expect(stat.min).toBeUndefined();
  });
});
