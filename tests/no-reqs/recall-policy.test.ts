/**
 * The strict recall policy — the defect that started this work, stated as rules.
 *
 * The reported turn asked for the packages it had just been shown to be laid out
 * as three products. The system searched the dataset instead and came back with
 * three unrelated rows. A recall is therefore only allowed to answer from what
 * was already said: when the datum is not there, it says so and offers to search.
 * It never quietly substitutes a different dataset for the missing answer.
 *
 * The rules are prompt text, so what is pinned here is that each rule is present
 * and that the two cases — something to recall, nothing to recall — are told
 * apart. A model cannot be unit-tested; the instructions it is given can.
 */
import { describe, expect, it } from "bun:test";
import { recallDirective } from "../../src/domain/conversation/recall-policy";

describe("recallDirective with prior turns", () => {
  const directive = recallDirective({ kind: "recall", hasPriorTurns: true });

  it("answers from the conversation", () => {
    expect(directive.source).toBe("prior-turns");
  });

  it("forbids answering from anything else", () => {
    expect(directive.rules).toContain("ONLY");
    expect(directive.rules.toLowerCase()).toContain("do not search");
  });

  it("requires the missing datum to be admitted, and a search to be offered", () => {
    const rules = directive.rules.toLowerCase();
    expect(rules).toContain("not");
    expect(rules).toContain("say so");
    expect(rules).toContain("offer to search");
  });

  it("forbids substituting other data for the missing answer", () => {
    expect(directive.rules.toLowerCase()).toContain("never substitute");
  });

  it("does not tell the model to render a payload nobody asked for", () => {
    expect(directive.rules).not.toContain("display_payload");
  });
});

describe("recallDirective for a transform", () => {
  const directive = recallDirective({
    kind: "transform",
    hasPriorTurns: true,
    displayHint: "ecommerce",
  });

  it("names the display the reader asked for", () => {
    expect(directive.rules).toContain("ecommerce");
    expect(directive.rules).toContain("display_payload");
  });

  it("requires the same items, not new ones", () => {
    const rules = directive.rules.toLowerCase();
    expect(rules).toContain("same");
    expect(rules).toContain("do not invent");
  });

  it("forbids inventing a value the earlier answer did not state", () => {
    const rules = directive.rules.toLowerCase();
    expect(rules).toContain("price");
    expect(rules).toContain("omit");
  });

  it("keeps the strict policy: a transform is still a recall", () => {
    expect(directive.source).toBe("prior-turns");
    expect(directive.rules.toLowerCase()).toContain("never substitute");
  });
});

describe("recallDirective with nothing to recall", () => {
  const directive = recallDirective({ kind: "transform", hasPriorTurns: false });

  it("says there is nothing to answer from", () => {
    expect(directive.source).toBe("none");
  });

  it("still refuses to search on its own", () => {
    expect(directive.rules.toLowerCase()).toContain("do not search");
  });

  it("tells the reader what happened and offers the search", () => {
    const rules = directive.rules.toLowerCase();
    expect(rules).toContain("nothing");
    expect(rules).toContain("offer to search");
  });

  it("does not ask for a payload built from nothing", () => {
    expect(directive.rules).not.toContain("display_payload");
  });
});
