import { describe, expect, it } from "bun:test";
import { displayDirective } from "../../src/application/chat/pipeline/tool-stage";

describe("displayDirective", () => {
  it("tells retrieve_structured the records are already rendered, so emit no payload", () => {
    const directive = displayDirective("retrieve_structured");
    expect(directive).toContain("already been rendered");
    expect(directive).toContain("Do NOT include a display_payload");
  });

  it("says nothing extra for a tool that answers from its records as usual", () => {
    // silkode writes its own deterministic answer — alone or merged with
    // another source — so the model is never asked to answer a read and needs
    // no directive.
    for (const tool of [
      "query",
      "text_response",
      "aggregate",
      "recall",
      "web_search",
      "silkode",
    ] as const) {
      expect(displayDirective(tool)).toBe("");
    }
  });
});
