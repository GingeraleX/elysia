/**
 * field-display-types.test.ts — how the import preview guesses each field's type.
 *
 * The module said "pure and unit-testable" and had no test. It decides what the
 * confirm step renders: an `image` field shown as text is a column of URLs where
 * a gallery should be, and a `product` field shown as text loses the price
 * formatting. The rules are also ordered — a name that matches two categories
 * takes the earlier one — so the order is part of the contract, not an accident
 * of how the `if`s were typed.
 */
import { describe, expect, it } from "bun:test";
import { detectFieldDisplayTypes } from "../../src/presentation/routes/collections-import/field-display-types";

const withValues = (...values: unknown[]): Record<string, unknown>[] =>
  values.map((v) => ({ f: v }));

describe("detectFieldDisplayTypes", () => {
  it("classifies by field name", () => {
    const types = detectFieldDisplayTypes(
      ["image_url", "product_name", "created_at", "email", "description"],
      [],
    );
    expect(types).toEqual({
      // `image` is tested before `link`, so a name carrying both is an image.
      image_url: "image",
      product_name: "product",
      created_at: "event",
      email: "person",
      description: "text",
    });
  });

  it("splits compound names into segments before matching", () => {
    // `_` is a word character, so a \b-based match on "image_url" would miss the
    // "image" segment; the splitter is what makes the compound case work. The
    // separator itself does not matter — hyphen, dot and space all split.
    const types = detectFieldDisplayTypes(["created-at", "source.link", "user name"], []);
    expect(types).toEqual({
      "created-at": "event",
      "source.link": "link",
      "user name": "person",
    });
  });

  it("recognises created_at whatever separator the header used", () => {
    // The pair is only special joined, so a CSV header written "created-at" or
    // "created at" has to normalise to the same thing — while `created_by` stays
    // a person, which is why "created" is not simply a keyword.
    const types = detectFieldDisplayTypes(["created_at", "created-at", "created at"], []);
    expect(types).toEqual({ created_at: "event", "created-at": "event", "created at": "event" });
    expect(detectFieldDisplayTypes(["created_by"], []).created_by).toBe("text");
  });

  it("does not fuzzy-match a misspelled name", () => {
    // Segment matching is exact: "thubnail" is not "thumbnail", and the fallback
    // to text is what that costs.
    expect(detectFieldDisplayTypes(["thubnail"], []).thubnail).toBe("text");
  });

  it("falls back to sample values when the name says nothing", () => {
    const types = detectFieldDisplayTypes(
      ["f"],
      withValues("https://cdn.example/a.png", "https://cdn.example/b.jpg"),
    );
    expect(types.f).toBe("image");
  });

  it("classifies a plain link from values", () => {
    expect(detectFieldDisplayTypes(["f"], withValues("https://example.com/page")).f).toBe("link");
  });

  it("judges values, not the first one", () => {
    // One image among text URLs is still an image column: the rule is "some", and
    // a gallery with holes is what the alternative produced.
    expect(
      detectFieldDisplayTypes(["f"], withValues("n/a", "", "https://cdn.example/a.png")).f,
    ).toBe("image");
  });

  it("leaves an unknown field as text", () => {
    expect(detectFieldDisplayTypes(["mystery"], withValues("nothing in particular")).mystery).toBe(
      "text",
    );
  });

  it("returns one entry per field, in the order given", () => {
    const fields = ["b_url", "a_date", "c"];
    const types = detectFieldDisplayTypes(fields, []);
    expect(Object.keys(types)).toEqual(fields);
  });

  it("handles no fields and no samples", () => {
    expect(detectFieldDisplayTypes([], [])).toEqual({});
  });

  it("ignores null and empty samples instead of classifying them", () => {
    expect(detectFieldDisplayTypes(["f"], withValues(null, undefined, "")).f).toBe("text");
  });
});
