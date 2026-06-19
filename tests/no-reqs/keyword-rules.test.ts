import { describe, expect, it } from "bun:test";
import {
  decideByKeyword,
  keywordRuleIds,
  type KeywordRule,
} from "../../src/application/agents/agent-service";

describe("keyword routing registry", () => {
  it("keeps the documented priority order", () => {
    expect(keywordRuleIds()).toEqual([
      "aggregate",
      "visualize",
      "table",
      "ticket",
      "product",
      "document",
      "conversation",
      "message",
    ]);
  });

  it("routes by the first matching rule", () => {
    expect(decideByKeyword("how many services per tenant", true)?.tool).toBe("aggregate");
    expect(decideByKeyword("show me a table of documents", true)).toMatchObject({
      tool: "retrieve_structured",
      displayHint: "table",
    });
  });

  it("skips collection-backed rules when the tenant has no collections", () => {
    expect(decideByKeyword("how many services", false)).toMatchObject({
      tool: "text_response",
      reasoningKey: "noCollections",
    });
  });

  it("accepts an injected rule set, so a new tool needs no edit here", () => {
    const custom: KeywordRule = {
      id: "custom",
      requiresCollections: true,
      patterns: [/\bcustom-tool\b/i],
      decision: { tool: "text_response", reasoningKey: "noCollections" },
    };
    expect(decideByKeyword("use the custom-tool", true, [custom])?.tool).toBe("text_response");
    expect(decideByKeyword("nothing matches here", true)).toBeNull();
  });
});
