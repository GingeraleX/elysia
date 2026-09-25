import { describe, expect, it } from "bun:test";
import { buildConversationMessages } from "../../src/application/chat/pipeline/conversation-messages";
import { TURN_CONTENT_BUDGET, trimTurnContent } from "../../src/domain/conversation/turn-content";

/**
 * What the answer model is actually shown of the previous turns.
 *
 * Two failures are pinned here. The gate was English-only, so an Italian
 * follow-up reached the model with no history at all. And each turn was cut at
 * 500 characters, which lands in the middle of the prose and drops the trailing
 * ```display_payload block — the very thing a "show them as products" turn needs.
 */

const PAYLOAD = [
  "```display_payload",
  JSON.stringify(
    {
      type: "ecommerce",
      items: [
        { name: "Solo", price: "€ 19/mese" },
        { name: "Team", price: "€ 49/mese" },
        { name: "Large", price: "€ 99/mese" },
      ],
    },
    null,
    2,
  ),
  "```",
].join("\n");

const LONG_PROSE = "Enviria offre tre pacchetti. ".repeat(120);

function history() {
  return [
    { role: "user", content: "elenca i pacchetti di enviria" },
    { role: "assistant", content: `${LONG_PROSE}\n\n${PAYLOAD}` },
  ];
}

describe("buildConversationMessages", () => {
  it("shows the history for an Italian request to re-present the answer", () => {
    const messages = buildConversationMessages("impaginali come 3 prodotti", history(), "it");
    expect(messages.length).toBe(2);
    expect(messages[0]).toEqual({ role: "user", content: "elenca i pacchetti di enviria" });
    expect(messages[1]?.role).toBe("assistant");
  });

  it("shows the history for an Italian question about what was said", () => {
    const messages = buildConversationMessages(
      "qual era il prezzo del piano Large?",
      history(),
      "it",
    );
    expect(messages.length).toBe(2);
  });

  it("shows the history for the English equivalent", () => {
    const messages = buildConversationMessages("show them as 3 products", history(), "en");
    expect(messages.length).toBe(2);
  });

  it("withholds the history from a self-contained Italian question", () => {
    expect(buildConversationMessages("elenca i pacchetti di enviria", history(), "it")).toEqual([]);
  });

  it("withholds the history from a self-contained English question", () => {
    expect(buildConversationMessages("list the contracts signed in 2024", history(), "en")).toEqual(
      [],
    );
  });

  it("returns nothing when there is no history", () => {
    expect(buildConversationMessages("impaginali come 3 prodotti", [], "it")).toEqual([]);
  });

  it("keeps the display payload whole", () => {
    const messages = buildConversationMessages("impaginali come 3 prodotti", history(), "it");
    expect(messages[1]?.content).toContain(PAYLOAD);
    expect(messages[1]?.content).toContain('"name": "Large"');
  });

  it("keeps only the four most recent turns", () => {
    const long = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn ${i}`,
    }));
    const messages = buildConversationMessages("show them as 3 products", long, "en");
    expect(messages.map((m) => m.content)).toEqual(["turn 6", "turn 7", "turn 8", "turn 9"]);
  });

  it("reads the text field when content is absent", () => {
    const messages = buildConversationMessages(
      "show them as 3 products",
      [{ type: "system", text: "the previous answer" }],
      "en",
    );
    expect(messages).toEqual([{ role: "assistant", content: "the previous answer" }]);
  });

  it("drops turns with nothing to say", () => {
    const messages = buildConversationMessages(
      "show them as 3 products",
      [
        { role: "assistant", content: "" },
        { role: "user", content: "and the price?" },
      ],
      "en",
    );
    expect(messages).toEqual([{ role: "user", content: "and the price?" }]);
  });
});

describe("trimTurnContent", () => {
  it("leaves content that already fits untouched", () => {
    const content = `short answer\n\n${PAYLOAD}`;
    expect(trimTurnContent(content, TURN_CONTENT_BUDGET)).toBe(content);
  });

  it("leaves an empty turn empty", () => {
    expect(trimTurnContent("", TURN_CONTENT_BUDGET)).toBe("");
  });

  it("cuts long prose to the budget", () => {
    const trimmed = trimTurnContent(LONG_PROSE, 100);
    expect(trimmed.length).toBe(100);
    expect(LONG_PROSE.startsWith(trimmed)).toBe(true);
  });

  it("spends the budget on prose and keeps the block whole", () => {
    const content = `${LONG_PROSE}\n\n${PAYLOAD}`;
    const trimmed = trimTurnContent(content, 2000);
    expect(trimmed).toContain(PAYLOAD);
    expect(trimmed.length).toBe(2000);
  });

  it("keeps a block that is larger than the whole budget", () => {
    const huge = `\`\`\`display_payload\n${"x".repeat(3000)}\n\`\`\``;
    expect(trimTurnContent(huge, 2000)).toBe(huge);
  });

  it("keeps every block and preserves their order", () => {
    const first = '```chart_payload\n{"a":1}\n```';
    const second = '```display_payload\n{"b":2}\n```';
    const content = `${LONG_PROSE}${first}${LONG_PROSE}${second}`;
    const trimmed = trimTurnContent(content, 2000);
    expect(trimmed.indexOf(first)).toBeGreaterThan(-1);
    expect(trimmed.indexOf(second)).toBeGreaterThan(trimmed.indexOf(first));
    expect(trimmed.length).toBe(2000);
  });

  it("raises the budget above the old 500-character cut", () => {
    expect(TURN_CONTENT_BUDGET).toBeGreaterThan(500);
  });
});
