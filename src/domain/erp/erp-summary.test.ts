import { describe, expect, it } from "bun:test";
import { getMessages, type Locale } from "../locales";
import type { ErpWriteQuery } from "./erp-writer";
import { erpUndoSummary, erpWriteSummary } from "./erp-summary";

const createNamed: ErpWriteQuery = {
  method: "create",
  model: "crm.lead",
  records: [{ name: "Acme" }],
};
const createBare: ErpWriteQuery = {
  method: "create",
  model: "crm.lead",
  records: [{ contact_name: "Bob" }],
};
const createBulk: ErpWriteQuery = {
  method: "create",
  model: "crm.lead",
  records: [{ name: "Acme" }, { name: "Beta" }, { name: "Gamma" }],
};
const update: ErpWriteQuery = {
  method: "write",
  model: "crm.lead",
  ids: [60],
  vals: { name: "Done" },
};
const updateMany: ErpWriteQuery = {
  method: "write",
  model: "crm.lead",
  ids: [60, 61],
  vals: { name: "Done", active: false },
};

describe("erpWriteSummary", () => {
  it("names a create from its vals, in the reader's language", () => {
    // The summary used to be the author model's free text — English in an
    // Italian session. It is built from the query instead, so it cannot drift.
    expect(erpWriteSummary(createNamed, getMessages("it"))).toBe("Crea crm.lead 'Acme'");
    expect(erpWriteSummary(createNamed, getMessages("en"))).toBe("Create crm.lead 'Acme'");
  });

  it("falls back to the model when the create has no name field", () => {
    expect(erpWriteSummary(createBare, getMessages("it"))).toBe("Crea crm.lead");
  });

  it("ignores a name that is not text", () => {
    const query: ErpWriteQuery = {
      method: "create",
      model: "crm.lead",
      records: [{ name: 7 }],
    };
    expect(erpWriteSummary(query, getMessages("it"))).toBe("Crea crm.lead");
  });

  it("counts a bulk create instead of naming one of its records", () => {
    expect(erpWriteSummary(createBulk, getMessages("it"))).toBe("Crea 3 record in crm.lead");
    expect(erpWriteSummary(createBulk, getMessages("en"))).toBe("Create 3 records in crm.lead");
  });

  it("lists an edit's target ids and changed fields", () => {
    expect(erpWriteSummary(update, getMessages("it"))).toBe("Aggiorna crm.lead #60 (name)");
  });

  it("counts a bulk edit instead of listing every target id", () => {
    const bulk: ErpWriteQuery = {
      method: "write",
      model: "crm.lead",
      ids: [60, 61, 62],
      vals: { name: "Done" },
    };
    expect(erpWriteSummary(updateMany, getMessages("it"))).toBe(
      "Aggiorna 2 record in crm.lead (name, active)",
    );
    expect(erpWriteSummary(bulk, getMessages("it"))).toBe("Aggiorna 3 record in crm.lead (name)");
    expect(erpWriteSummary(bulk, getMessages("en"))).toBe("Update 3 records in crm.lead (name)");
  });

  it("speaks every shipped locale without leaving a placeholder behind", () => {
    const locales: Locale[] = ["en", "it", "de", "fr", "es", "pt", "ja", "nl", "sv", "zh"];
    for (const locale of locales) {
      const messages = getMessages(locale);
      for (const query of [createNamed, createBare, createBulk, update, updateMany]) {
        const summary = erpWriteSummary(query, messages);
        expect(summary.length).toBeGreaterThan(0);
        expect(summary).not.toContain("{");
      }
      expect(erpUndoSummary("X", messages)).not.toContain("{");
    }
  });
});

describe("erpUndoSummary", () => {
  it("prefixes the original summary in the reader's language", () => {
    expect(erpUndoSummary("Crea crm.lead 'Acme'", getMessages("it"))).toBe(
      "Ripristino: Crea crm.lead 'Acme'",
    );
    expect(erpUndoSummary("Create crm.lead 'Acme'", getMessages("en"))).toBe(
      "Undo: Create crm.lead 'Acme'",
    );
  });
});
