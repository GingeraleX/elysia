import { describe, expect, it } from "bun:test";
import { resolveDisplayTypes } from "../../src/domain/display/display-types";

/**
 * The import request carries a field-display mapping in two places, and the
 * handler used to read only the one the UI does not send.
 *
 * `data-import-hub.tsx` posts `field_display_types` at the top level of the body
 * and puts nothing by that name inside `embedder_config`, while the route read
 * `embedderConfig.field_display_types` — so every display type chosen in the
 * wizard was dropped and every collection's `display_mappings` came out empty.
 *
 * These cases fix the contract in both directions: the top level is read (the
 * bug), and the nested placement still works (the callers the route's own cast
 * says exist). They are unit tests rather than route tests on purpose: reaching
 * the same line through the handler means embedding a file, which loads a model.
 */
describe("resolveDisplayTypes", () => {
  it("reads the top-level placement, which is what the UI sends", () => {
    const mappings = resolveDisplayTypes({
      topLevel: { price: "chart_bar", logo: "image", notes: "text" },
      nested: undefined,
    });
    expect(mappings).toEqual({ price: "chart_bar", logo: "image", notes: "text" });
  });

  it("still reads the nested placement", () => {
    const mappings = resolveDisplayTypes({
      topLevel: undefined,
      nested: { price: "chart_line" },
    });
    expect(mappings).toEqual({ price: "chart_line" });
  });

  it("merges both, with the top level winning per field", () => {
    const mappings = resolveDisplayTypes({
      topLevel: { price: "chart_bar", notes: "text" },
      nested: { price: "chart_line", logo: "image" },
    });
    // The field both name follows the live placement; the field only the legacy
    // placement names is kept rather than dropped.
    expect(mappings).toEqual({ price: "chart_bar", notes: "text", logo: "image" });
  });

  it("falls back to text for a type it does not know", () => {
    const mappings = resolveDisplayTypes({
      topLevel: { price: "hologram", notes: "text" },
    });
    // The field is kept: an unrecognised type renders as text, it does not
    // disappear from the collection's mapping.
    expect(mappings).toEqual({ price: "text", notes: "text" });
  });

  it("treats a non-string value as text rather than dropping the field", () => {
    const mappings = resolveDisplayTypes({ topLevel: { price: 42, logo: null } });
    expect(mappings).toEqual({ price: "text", logo: "text" });
  });

  it("ignores placements that are not objects", () => {
    expect(resolveDisplayTypes({ topLevel: "price:chart_bar", nested: null })).toEqual({});
    expect(resolveDisplayTypes({ topLevel: ["price"], nested: 7 })).toEqual({});
  });

  it("returns an empty mapping when neither placement is present", () => {
    expect(resolveDisplayTypes({})).toEqual({});
  });
});
