/**
 * A recalled answer is a derived artifact, not evidence.
 *
 * The product promises answers supported by document, page and date. An earlier
 * answer is none of those: it is something this assistant asserted, which may
 * itself have been wrong. So the section carries the earlier answer's own
 * sources and its own `_REF_ID`s forward, labels the whole thing as prior
 * assertions, and mints nothing.
 *
 * The payload block is carried verbatim for the same reason: a transform re-renders
 * the items the reader was already shown, and identifiers invented on the way
 * would point at records nobody retrieved.
 */
import { describe, expect, it } from "bun:test";
import type { RecalledTurn } from "../../src/domain/conversation/recall-ranking";
import { conversationSection } from "../../src/domain/brain/conversation-section";
import { recallDirective } from "../../src/domain/conversation/recall-policy";

const PAYLOAD =
  '```display_payload\n{"type":"table","objects":[{"name":"Solo","_REF_ID":"ref_0"},{"name":"Team","_REF_ID":"ref_1"}]}\n```';

function entry(overrides: Partial<RecalledTurn> = {}): RecalledTurn {
  return {
    turn: {
      queryId: "q1",
      query: "elenca i pacchetti di enviria",
      answer: `Enviria offre tre pacchetti: Solo, Team e Large.\n\n${PAYLOAD}`,
      sources: ["Listino 2026.pdf", "Offerta.pdf"],
    },
    ...overrides,
  };
}

const directive = recallDirective({ kind: "transform", hasPriorTurns: true });

describe("conversationSection", () => {
  it("labels the turns as prior assertions rather than retrieved evidence", () => {
    const section = conversationSection([entry()], directive);

    expect(section).toContain("PREVIOUS TURNS");
    expect(section.toLowerCase()).toContain("assert");
    expect(section.toLowerCase()).toContain("not retrieved evidence");
  });

  it("carries the question and the answer that was given", () => {
    const section = conversationSection([entry()], directive);

    expect(section).toContain("elenca i pacchetti di enviria");
    expect(section).toContain("Enviria offre tre pacchetti: Solo, Team e Large.");
  });

  it("carries the payload block whole, with the identifiers it was written with", () => {
    const section = conversationSection([entry()], directive);

    expect(section).toContain(PAYLOAD);
    expect(section.match(/_REF_ID/g)).toHaveLength(2);
    expect(section).toContain("ref_0");
    expect(section).toContain("ref_1");
  });

  it("names the documents the earlier answer came from", () => {
    const section = conversationSection([entry()], directive);

    expect(section).toContain("Listino 2026.pdf");
    expect(section).toContain("Offerta.pdf");
  });

  it("says when the earlier answer recorded no sources", () => {
    const section = conversationSection(
      [entry({ turn: { ...entry().turn, sources: [] } })],
      directive,
    );

    expect(section.toLowerCase()).toContain("no sources");
  });

  it("marks a downvoted answer so the model corrects it rather than repeats it", () => {
    const section = conversationSection([entry({ feedback: 0 })], directive);

    expect(section.toLowerCase()).toContain("unhelpful");
    expect(section.toLowerCase()).toContain("correct");
  });

  it("marks an answer the reader valued", () => {
    expect(conversationSection([entry({ feedback: 2 })], directive).toLowerCase()).toContain(
      "valued",
    );
    expect(conversationSection([entry({ feedback: 1 })], directive).toLowerCase()).toContain(
      "helpful",
    );
  });

  it("says nothing about a rating nobody cast", () => {
    const section = conversationSection([entry()], directive);

    expect(section.toLowerCase()).not.toContain("unhelpful");
    expect(section.toLowerCase()).not.toContain("rating");
  });

  it("keeps the turns in the order they happened", () => {
    const second: RecalledTurn = {
      turn: { queryId: "q2", query: "e i prezzi?", answer: "Solo costs €X.", sources: [] },
    };
    const section = conversationSection([entry(), second], directive);

    expect(section.indexOf("elenca i pacchetti")).toBeLessThan(section.indexOf("e i prezzi?"));
  });

  it("ends with the rules the answer must follow", () => {
    const section = conversationSection([entry()], directive);

    expect(section.trimEnd().endsWith(directive.rules.trimEnd())).toBe(true);
  });

  it("is the rules alone when there is nothing to recall", () => {
    const empty = recallDirective({ kind: "recall", hasPriorTurns: false });
    const section = conversationSection([], empty);

    expect(section).toContain(empty.rules);
    expect(section).not.toContain("PREVIOUS TURNS");
  });
});
