import { describe, expect, it } from "bun:test";
import {
  digestTableFences,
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

describe("digestTableFences", () => {
  it("replaces a table fence with source, row count and exact columns", () => {
    const digest = digestTableFences(`Letti 2 risultati.\n\n${fence(table)}`);
    expect(digest).toContain("Letti 2 risultati.");
    expect(digest).toContain("Silkode Demo / crm.lead");
    expect(digest).toContain("2 rows");
    expect(digest).toContain("id, name, probability");
    expect(digest).not.toContain("display_payload");
    expect(digest).not.toContain("Lead A");
  });

  it("leaves prose and unparseable fences alone", () => {
    expect(digestTableFences("plain answer")).toBe("plain answer");
    const broken = "```display_payload\n{not json}\n```";
    expect(digestTableFences(broken)).toBe(broken);
  });

  it("digests every fence in a multi-table turn", () => {
    const second = { ...table, metadata: { collection_name: "Silkode Demo / res.partner" } };
    const digest = digestTableFences(`${fence(table)}\n${fence(second)}`);
    expect(digest).toContain("Silkode Demo / crm.lead");
    expect(digest).toContain("Silkode Demo / res.partner");
    expect(digest).not.toContain("display_payload");
  });

  it("names an empty table without inventing columns", () => {
    const digest = digestTableFences(fence({ ...table, objects: [] }));
    expect(digest).toContain("0 rows");
    expect(digest).not.toContain("columns:");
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

  it("keeps the numbered-list contract and the reader's language", () => {
    const prompt = followUpSystemPrompt("it");
    expect(prompt).toContain("1. ... 2. ... 3. ...");
    expect(prompt).toContain("Italiano");
  });
});
