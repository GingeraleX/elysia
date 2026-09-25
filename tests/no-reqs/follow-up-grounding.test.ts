import { describe, expect, it } from "bun:test";
import {
  digestDisplayFences,
  followUpSystemPrompt,
} from "../../src/application/chat/follow-up-context";

const fence = (payload: unknown) => `\`\`\`display_payload\n${JSON.stringify(payload)}\n\`\`\``;
const table = {
  type: "table",
  objects: [
    { id: 4, name: "Lead A", probability: 0 },
    { id: 20, name: "Lead B", probability: 100 },
  ],
  metadata: { collection_name: "Silkode Demo / crm.lead", query_text: "hot leads" },
};
const documents = {
  type: "document",
  objects: [
    { title: "Preventivo P-2025-033", content: "Quotation for the coffee supply.", author: "" },
    { title: "Preventivo P-2025-044", content: "Quotation for the pastry supply.", author: "" },
  ],
  metadata: { collection_name: "Preventivi", query_text: "list all the quotations" },
};

describe("digestDisplayFences", () => {
  it("replaces a table fence with source, row count and exact columns", () => {
    const digest = digestDisplayFences(`Letti 2 risultati.\n\n${fence(table)}`);
    expect(digest).toContain("Letti 2 risultati.");
    expect(digest).toContain("Silkode Demo / crm.lead");
    expect(digest).toContain("2 rows");
    expect(digest).toContain("id, name, probability");
    expect(digest).not.toContain("display_payload");
    expect(digest).not.toContain("Lead A");
  });

  it("replaces a document fence with source, record count and titles, not bodies", () => {
    const digest = digestDisplayFences(`Recuperati 2 record.\n\n${fence(documents)}`);
    expect(digest).toContain("Recuperati 2 record.");
    expect(digest).toContain("Preventivi");
    expect(digest).toContain("2 records");
    expect(digest).toContain("Preventivo P-2025-033");
    expect(digest).toContain("Preventivo P-2025-044");
    expect(digest).not.toContain("display_payload");
    expect(digest).not.toContain("coffee supply");
  });

  it("caps a long title list so the digest stays one line", () => {
    const many = {
      ...documents,
      objects: Array.from({ length: 14 }, (_, i) => ({ title: `Doc ${i}`, content: "body" })),
    };
    const digest = digestDisplayFences(fence(many));
    expect(digest).toContain("14 records");
    expect(digest).toContain("Doc 9");
    expect(digest).not.toContain("Doc 10");
    expect(digest).toContain("(+4 more)");
  });

  it("leaves prose and unparseable fences alone", () => {
    expect(digestDisplayFences("plain answer")).toBe("plain answer");
    const broken = "```display_payload\n{not json}\n```";
    expect(digestDisplayFences(broken)).toBe(broken);
  });

  it("digests every fence in a merged documents-and-ERP turn", () => {
    const digest = digestDisplayFences(`${fence(documents)}\n\n${fence(table)}`);
    expect(digest).toContain("Preventivi");
    expect(digest).toContain("Silkode Demo / crm.lead");
    expect(digest).not.toContain("display_payload");
  });

  it("names an empty table without inventing columns", () => {
    const digest = digestDisplayFences(fence({ ...table, objects: [] }));
    expect(digest).toContain("0 rows");
    expect(digest).not.toContain("columns:");
  });

  it("names an empty document list without inventing titles", () => {
    const digest = digestDisplayFences(fence({ ...documents, objects: [] }));
    expect(digest).toContain("0 records");
    expect(digest).not.toContain("titles:");
  });
});

describe("followUpSystemPrompt", () => {
  it("grounds suggestions in the shown table's exact columns", () => {
    const prompt = followUpSystemPrompt("en");
    expect(prompt).toContain("exactly 3");
    expect(prompt).toContain("exact columns");
    expect(prompt).toContain("never invent");
    expect(prompt).toContain("Respond in English.");
  });

  it("grounds suggestions in a document digest's titles", () => {
    const prompt = followUpSystemPrompt("en");
    expect(prompt).toContain("document digest");
    expect(prompt).toContain("titles");
  });

  it("keeps the numbered-list contract and the reader's language", () => {
    const prompt = followUpSystemPrompt("it");
    expect(prompt).toContain("1. ... 2. ... 3. ...");
    expect(prompt).toContain("Italiano");
  });

  it("mandates the user's own voice: imperative actions, natural questions", () => {
    const prompt = followUpSystemPrompt("en");
    expect(prompt).toContain("user's own next message");
    expect(prompt).toContain("direct imperative");
    expect(prompt).toContain("natural question");
  });

  it("shows few-shot examples of the target voice, marked as voice only", () => {
    const prompt = followUpSystemPrompt("en");
    expect(prompt).toContain("1. Create a task");
    expect(prompt).toContain("2. Show me");
    expect(prompt).toContain("3. Which");
    expect(prompt).toContain("voice only");
  });
});
