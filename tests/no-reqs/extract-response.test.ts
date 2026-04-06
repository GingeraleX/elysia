/**
 * The extract stage's pure core: a completion in, records out.
 *
 * This is the step `local.ts` used to copy four times — once for text, once per
 * window, once for the Brain retry, once for the PDF fallback — each slightly
 * different, and none of them reachable without a router on :8090. The copies had
 * already drifted: the window path dropped micro-records and the OCR-down fallback
 * never stamped `source_filename`.
 *
 * Everything asserted here runs with no fetch, no model and no settings.
 */
import { describe, expect, it } from "bun:test";
import {
  errorMessage,
  isTimeoutError,
  parseCompletion,
  readChoice,
  recordsFromBody,
} from "../../src/services/ingestion/extract/response";

const record = (content: string, extra: Record<string, unknown> = {}) => ({
  content,
  category: "general",
  keywords: [],
  primary_date: null,
  primary_value: null,
  status: "open",
  priority: "medium",
  image_url: "",
  chart_labels: [],
  chart_values: [],
  raw_details: null,
  ...extra,
});

/** A chat-completions body as the local router returns it. */
const completion = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  choices: [{ message, finish_reason: "stop", ...extra }],
  usage: { prompt_tokens: 12, completion_tokens: 34 },
});

describe("readChoice", () => {
  it("prefers content over reasoning_content", () => {
    const choice = readChoice(completion({ content: "answer", reasoning_content: "thought" }));

    expect(choice.text).toBe("answer");
    expect(choice.usedReasoning).toBe(false);
    expect(choice.finishReason).toBe("stop");
  });

  it("falls back to reasoning_content when content is empty", () => {
    // The defect this replaces: a thinking model that ran out of max_tokens
    // mid-thought has an empty content and the JSON already in reasoning_content.
    // Reading only content turned those files into zero records.
    const choice = readChoice(
      completion({ content: "   ", reasoning_content: '[{"content":"x"}]' }),
    );

    expect(choice.text).toBe('[{"content":"x"}]');
    expect(choice.usedReasoning).toBe(true);
  });

  it("does not prefer reasoning when content has anything in it", () => {
    const choice = readChoice(
      completion({ content: "partial", reasoning_content: "longer thought" }),
    );

    expect(choice.text).toBe("partial");
    expect(choice.usedReasoning).toBe(false);
  });

  it("reports the token usage and finish reason for the caller's log line", () => {
    const choice = readChoice(completion({ content: "" }, { finish_reason: "length" }));

    expect(choice.finishReason).toBe("length");
    expect(choice.promptTokens).toBe(12);
    expect(choice.completionTokens).toBe(34);
  });

  it("reads a body with no choices as empty rather than throwing", () => {
    for (const body of [null, "ok", {}, { choices: [] }, { choices: [null] }]) {
      const choice = readChoice(body);
      expect(choice.text).toBe("");
      expect(choice.finishReason).toBe("");
      expect(choice.promptTokens).toBeUndefined();
    }
  });

  it("ignores a message whose fields are not strings", () => {
    const choice = readChoice(completion({ content: 42, reasoning_content: ["x"] }));

    expect(choice.text).toBe("");
    expect(choice.rawContent).toBe("");
  });
});

describe("parseCompletion", () => {
  it("parses the JSON and stamps every record with its file", () => {
    const body = completion({ content: JSON.stringify([record("first"), record("second")]) });

    const { records, strippedLength } = parseCompletion(body, "invoices.jsonl");

    expect(records.map((r) => r.content)).toEqual(["first", "second"]);
    expect(records.every((r) => r.source_filename === "invoices.jsonl")).toBe(true);
    expect(strippedLength).toBeGreaterThan(0);
  });

  it("strips thinking blocks before parsing", () => {
    const body = completion({
      content: `<think>scheming about the prompt</think>${JSON.stringify([record("kept")])}`,
    });

    expect(recordsFromBody(body, "a.txt").map((r) => r.content)).toEqual(["kept"]);
  });

  it("parses a completion whose content was empty and whose reasoning holds the JSON", () => {
    const body = completion({
      content: "",
      reasoning_content: JSON.stringify([record("salvaged")]),
    });

    expect(recordsFromBody(body, "a.txt").map((r) => r.content)).toEqual(["salvaged"]);
  });

  it("drops micro-records only when a minimum length is given", () => {
    const body = completion({ content: JSON.stringify([record("ab"), record("a".repeat(61))]) });

    // The windowed path has always filtered out fragments; the full-document
    // paths keep whatever the model produced.
    expect(recordsFromBody(body, "a.txt")).toHaveLength(2);
    expect(recordsFromBody(body, "a.txt", { minLength: 61 }).map((r) => r.content.length)).toEqual([
      61,
    ]);
  });

  it("returns no records for prose, truncation or an empty answer", () => {
    expect(
      recordsFromBody(completion({ content: "I could not find any records." }), "a.txt"),
    ).toEqual([]);
    expect(recordsFromBody(completion({ content: "" }), "a.txt")).toEqual([]);
    expect(recordsFromBody(null, "a.txt")).toEqual([]);
  });

  it("keeps the complete records of a truncated array", () => {
    const truncated = `[${JSON.stringify(record("complete"))}, {"content": "cut off midway`;

    expect(
      recordsFromBody(completion({ content: truncated }), "a.txt").map((r) => r.content),
    ).toEqual(["complete"]);
  });
});

describe("isTimeoutError", () => {
  it("recognises an abort and the timeout wordings", () => {
    const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    expect(isTimeoutError(abort)).toBe(true);
    expect(isTimeoutError(new Error("request timed out"))).toBe(true);
    expect(isTimeoutError(new Error("TIMEOUT after 180s"))).toBe(true);
  });

  it("does not classify a refusal or any other failure as a timeout", () => {
    expect(isTimeoutError(new Error("fetch failed"))).toBe(false);
    expect(isTimeoutError("plain string failure")).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
  });
});

describe("errorMessage", () => {
  it("reads the message of a thrown value, and stringifies anything else", () => {
    expect(errorMessage(new Error("model offline"))).toBe("model offline");
    expect(errorMessage({ message: "object failure" })).toBe("object failure");
    expect(errorMessage("string failure")).toBe("string failure");
    expect(errorMessage({ code: 500 })).toBe("[object Object]");
  });
});
