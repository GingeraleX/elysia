/**
 * viewEnvironment.test.ts — what a tool outcome may show the reader.
 *
 * The payload is the one place in the reasoning view where raw tenant rows are
 * put on the wire, so the tests are mostly about what must NOT come out: secret
 * columns, unmasked credentials inside text, unbounded cells, and rows beyond
 * the preview.
 */

import { describe, it, expect } from "bun:test";
import {
  MAX_CELL_CHARS,
  MAX_PREVIEW_COLUMNS,
  MAX_PREVIEW_ROWS,
  buildViewEnvironment,
  isSensitiveKey,
  previewColumns,
  sanitiseCell,
} from "../../src/application/chat/view-environment";
import { at, defined } from "../support/narrow";

const row = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  category: "invoice",
  content: "Fattura 42",
  source_filename: "fattura-42.pdf",
  ...extra,
});

describe("isSensitiveKey", () => {
  it("matches credential-shaped column names", () => {
    for (const key of [
      "api_key",
      "apiKey",
      "API-KEY",
      "password",
      "passwd",
      "secret",
      "client_secret",
      "token",
      "access_token",
      "authorization",
      "cookie",
      "credential",
      "private_key",
    ]) {
      expect(isSensitiveKey(key)).toBe(true);
    }
  });

  it("leaves ordinary columns alone", () => {
    for (const key of ["category", "content", "source_filename", "primary_date", "status"]) {
      expect(isSensitiveKey(key)).toBe(false);
    }
  });
});

describe("sanitiseCell", () => {
  it("passes primitives through unchanged", () => {
    expect(sanitiseCell(42)).toBe(42);
    expect(sanitiseCell(true)).toBe(true);
    expect(sanitiseCell(false)).toBe(false);
    expect(sanitiseCell(null)).toBe(null);
    expect(sanitiseCell(undefined)).toBe(null);
  });

  it("redacts a live-looking key inside text", () => {
    const cell = sanitiseCell("Authorization: sk-abcdefghijklmnop");
    expect(cell).toBe("Authorization: [redacted-key]");
    expect(String(cell)).not.toContain("abcdefghijklmnop");
  });

  it("redacts key=value style credentials", () => {
    const cell = sanitiseCell("api_key=supersecretvalue123");
    expect(String(cell)).not.toContain("supersecretvalue123");
    expect(String(cell)).toContain("[redacted]");
  });

  it("flattens objects and arrays to a string", () => {
    expect(sanitiseCell({ a: 1 })).toBe('{"a":1}');
    expect(sanitiseCell([1, 2])).toBe("[1,2]");
  });

  it("truncates a long cell to the cap, keeping a marker", () => {
    const cell = String(sanitiseCell("x".repeat(MAX_CELL_CHARS + 50)));
    expect(cell.length).toBe(MAX_CELL_CHARS + 1);
    expect(cell.endsWith("…")).toBe(true);
  });

  it("survives a circular structure", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(typeof sanitiseCell(circular)).toBe("string");
  });
});

describe("previewColumns", () => {
  it("drops credential columns before reading their value", () => {
    const columns = previewColumns([row({ api_key: "sk-shouldneverappear" })]);
    expect(columns).not.toContain("api_key");
    expect(columns).toContain("content");
  });

  it("drops the noisy structural columns", () => {
    const columns = previewColumns([
      row({ raw_details: { big: "blob" }, chart_labels: ["a"], chart_values: [1] }),
    ]);
    expect(columns).toEqual(["category", "content", "source_filename"]);
  });

  it("keeps first-seen order across rows and unions keys", () => {
    const columns = previewColumns([row(), row({ extra: "later" })]);
    expect(columns).toEqual(["category", "content", "source_filename", "extra"]);
  });

  it("caps the column count", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < MAX_PREVIEW_COLUMNS + 5; i++) wide[`col_${i}`] = i;
    expect(previewColumns([wide])).toHaveLength(MAX_PREVIEW_COLUMNS);
  });
});

describe("buildViewEnvironment", () => {
  it("drops elements that are not rows instead of reading into them", () => {
    // A tool outcome is `unknown[]` at the boundary now: production passes typed
    // records, but nothing guarantees every element is one, and `Object.keys(null)`
    // used to take the whole turn down.
    const payload = buildViewEnvironment({
      tools: ["query"],
      metadata: [],
      records: [null, 42, "loose string", ["array"], row()],
    });

    expect(payload?.environment_preview).toHaveLength(1);
    expect(at(defined(payload).environment_preview).content).toBe("Fattura 42");
  });

  it("returns null when the tool produced no records", () => {
    expect(
      buildViewEnvironment({ tools: ["query"], metadata: [["records", 0]], records: [] }),
    ).toBeNull();
    expect(buildViewEnvironment({ tools: ["query"], metadata: [], records: null })).toBeNull();
    expect(buildViewEnvironment({ tools: ["query"], metadata: [], records: undefined })).toBeNull();
  });

  it("returns null when every column is dropped", () => {
    expect(
      buildViewEnvironment({
        tools: ["query"],
        metadata: [],
        records: [{ api_key: "x", password: "y", raw_details: {} }],
      }),
    ).toBeNull();
  });

  it("carries the tool name and the manifest", () => {
    const payload = buildViewEnvironment({
      tools: ["aggregate"],
      metadata: [
        ["collections", ["Invoices", "Tickets"]],
        ["records", 2],
      ],
      records: [row()],
    });
    expect(payload?.tool_names).toEqual(["aggregate"]);
    expect(payload?.metadata_keys).toEqual(["collections", "records"]);
    expect(payload?.metadata_values).toEqual([["Invoices", "Tickets"], 2]);
  });

  it("caps rows and reports only the previewed ones", () => {
    const records = Array.from({ length: MAX_PREVIEW_ROWS + 7 }, (_, i) =>
      row({ content: `record ${i}` }),
    );
    const payload = buildViewEnvironment({ tools: ["query"], metadata: [], records });
    expect(payload?.environment_preview).toHaveLength(MAX_PREVIEW_ROWS);
    expect(at(defined(payload).environment_preview).content).toBe("record 0");
  });

  it("never leaks a secret value into the preview", () => {
    const payload = buildViewEnvironment({
      tools: ["query"],
      metadata: [],
      records: [row({ api_key: "sk-live-abcdefghijkl", note: "token=abcdef1234567890" })],
    });
    const serialised = JSON.stringify(payload);
    expect(serialised).not.toContain("sk-live-abcdefghijkl");
    expect(serialised).not.toContain("abcdef1234567890");
    expect(serialised).toContain("[redacted]");
  });

  it("keeps booleans as booleans so the table can render them", () => {
    const payload = buildViewEnvironment({
      tools: ["query"],
      metadata: [],
      records: [{ paid: true, overdue: false, amount: 12.5 }],
    });
    expect(payload?.environment_preview[0]).toEqual({
      paid: true,
      overdue: false,
      amount: 12.5,
    });
  });

  it("fills a column a row does not have with null, not undefined", () => {
    const payload = buildViewEnvironment({
      tools: ["query"],
      metadata: [],
      records: [row({ extra: "present" }), row()],
    });
    expect(at(defined(payload).environment_preview, 1, "second preview row").extra).toBe(null);
  });
});
