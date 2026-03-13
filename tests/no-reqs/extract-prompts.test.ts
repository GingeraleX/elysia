/**
 * The prompt literals are data, not behaviour: these pin the few properties the
 * rest of the pipeline relies on, so a future reshuffle cannot silently drop the
 * context interpolation or the category list.
 */
import { describe, expect, it } from "bun:test";
import {
  BUSINESS_CATEGORIES,
  buildExtractionPrompt,
  buildSimpleExtractionPrompt,
} from "../../src/services/ingestion/extract/prompts";

describe("extraction prompts", () => {
  it("interpolates the context label into every content instruction", () => {
    const prompt = buildExtractionPrompt("Studio Martelli 2024");
    expect(prompt).toContain("[Studio Martelli 2024]");
    expect(prompt).not.toContain("${context}");
  });

  it("keeps the small-model prompt short but still context-aware", () => {
    const full = buildExtractionPrompt("X");
    const simple = buildSimpleExtractionPrompt("X");
    expect(simple).toContain("[X]");
    expect(simple.length).toBeLessThan(full.length);
  });

  it("declares the seven categories the schema stores", () => {
    expect(BUSINESS_CATEGORIES).toHaveLength(7);
    expect(new Set(BUSINESS_CATEGORIES).size).toBe(7);
  });
});
