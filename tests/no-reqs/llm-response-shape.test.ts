import { describe, expect, it, spyOn } from "bun:test";
import {
  stripThinkingFromLLMText,
  tryParseJson,
} from "../../src/application/collections/llm-response-shape";

/**
 * Characterisation for the LLM response-shape pipeline.
 *
 * The analysis stage sends every prompt with the instruction
 * "wrap your answer in `<ANSWER>…</ANSWER>`"; thinking models sometimes
 * ignore that and emit their reasoning chain either as XML, as a run of
 * plain-text headings ("Thinking Process:", "Step 1:", "Analyze the
 * Request:") or as a verbatim echo of the structured system prompt. The
 * four cases below are exactly the shapes observed against local Qwen3
 * and cloud DeepSeek — a wrong answer here is what made summaries show
 * the model's planning text to the user instead of the paragraph they
 * asked for.
 */

describe("stripThinkingFromLLMText", () => {
  it("prefers the ANSWER marker over every other shape", () => {
    const raw =
      "Thinking Process:\n\nI should explain the dataset first.\n\n<ANSWER>The dataset holds 500 invoices.</ANSWER>";
    expect(stripThinkingFromLLMText(raw)).toBe("The dataset holds 500 invoices.");
  });

  it("drops a closed  block and keeps the prose that follows", () => {
    const raw = "<think>counting rows</think>\n\nThe dataset holds 500 invoices.";
    expect(stripThinkingFromLLMText(raw)).toBe("The dataset holds 500 invoices.");
  });

  it("drops a closed <thinking> block (a Qwen3 spelling)", () => {
    const raw = "<thinking>planning here</thinking>\n\nReal answer.";
    expect(stripThinkingFromLLMText(raw)).toBe("Real answer.");
  });

  it("drops an unclosed opening thinking block, treating everything after it as reasoning", () => {
    // llama-server emits the opening tag then hits max_tokens before closing.
    const raw = "The answer is 42.\n\n<think>but wait, let me double-check…";
    expect(stripThinkingFromLLMText(raw)).toBe("The answer is 42.");
  });

  it("drops a `<|channel>thought … <channel|>` block (the DeepSeek R1 spelling)", () => {
    // The regex pins ONE pipe on each side of the word `channel` — a test
    // written against a double-pipe spelling would pass vacuously, because
    // no branch of the function strips that shape and the surrounding text
    // would just be returned unchanged.
    const raw = "<|channel>thoughtI should be careful here<channel|>\n\nVisible answer.";
    expect(stripThinkingFromLLMText(raw)).toBe("Visible answer.");
  });

  it("drops plain-text reasoning headings and returns the last substantial paragraph", () => {
    // The heading branch's fallback keeps only paragraphs longer than 40
    // characters, so a terse final answer is silently dropped here. That is
    // current behaviour; making it shorter still returns the intro paragraph,
    // which is exactly the wrong answer and worth pinning.
    const raw =
      "Thinking Process:\n\nI need to consider the shape of the data.\n\nThe dataset has 42 records, filtered from 118 across three months.";
    expect(stripThinkingFromLLMText(raw)).toBe(
      "The dataset has 42 records, filtered from 118 across three months.",
    );
  });

  it("walks every heading until the last paragraph survives (30-iteration cap)", () => {
    const raw = [
      "Step 1: load the file",
      "",
      "Step 2: filter nulls",
      "",
      "Step 3: report the count",
      "",
      "The dataset has 100 rows, filtered from 118.",
    ].join("\n");
    expect(stripThinkingFromLLMText(raw)).toBe("The dataset has 100 rows, filtered from 118.");
  });

  it("returns empty when a heading-only response has no prose paragraph to fall back to", () => {
    // The heuristic summary in the orchestrator takes over from here; the
    // function's own job is to say "this is still thinking", not to invent
    // a sentence.
    const raw = "Thinking:\n\nAnalyzing.\n\nConsidering options.\n\nDone.";
    expect(stripThinkingFromLLMText(raw)).toBe("");
  });

  it("refuses a prompt-echo whose density of `Label: value` lines exceeds the threshold", () => {
    // Model reproduced the system prompt instead of answering. Each line is
    // a prompt skeleton entry; without the guard this reaches the client
    // verbatim and looks like a real summary.
    const raw = [
      "Role: You are a data analyst.",
      "Task: Describe the dataset.",
      "Content Requirements: 4-6 sentences.",
      "Constraints: Do not use markdown.",
      "Input Data: 500 records.",
      "Output Format: Paragraph.",
    ].join("\n");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const stripped = stripThinkingFromLLMText(raw);
    warn.mockRestore();
    expect(stripped).toBe("");
  });

  it("leaves a plain, thinking-free response untouched", () => {
    const raw = "The dataset contains 500 invoices from Q1 2026.";
    expect(stripThinkingFromLLMText(raw)).toBe(raw);
  });
});

describe("tryParseJson", () => {
  it("decodes a bare JSON object", () => {
    expect(tryParseJson('{"a": 1}')).toEqual({ a: 1 });
  });

  it("prefers the ANSWER wrap over surrounding reasoning text", () => {
    const raw = 'Thinking:\n\nI should respond.\n\n<ANSWER>{"price": "chart_bar"}</ANSWER>';
    expect(tryParseJson(raw)).toEqual({ price: "chart_bar" });
  });

  it("unwraps a fenced json code block", () => {
    const raw = '```json\n{"field": "text"}\n```';
    expect(tryParseJson(raw)).toEqual({ field: "text" });
  });

  it("unwraps a fenced block without a language tag", () => {
    const raw = '```\n{"field": "text"}\n```';
    expect(tryParseJson(raw)).toEqual({ field: "text" });
  });

  it("loses a JSON blob embedded in prose when the prose's colon reads as a Label: value line", () => {
    // Current behaviour. The density guard at the end of
    // `stripThinkingFromLLMText` treats any line matching `[A-Za-z][^:]{0,40}:\s+\S`
    // as a prompt-echo; a sentence like "The mappings I suggest are {…}, enjoy."
    // matches, the whole thing returns "" and `tryParseJson` gives null.
    // The analysis stage's real prompts wrap the JSON in <ANSWER>…</ANSWER>
    // or a fenced block, so this shape never reaches the caller. Documented
    // rather than fixed because a structural checkpoint must not change
    // behaviour (project rule), and the fix belongs in a defect commit.
    expect(
      tryParseJson('The mappings I suggest are {"price": "chart_bar", "name": "text"}, enjoy.'),
    ).toBeNull();
  });

  it("returns null when nothing parses", () => {
    expect(tryParseJson("The dataset has 500 rows.")).toBeNull();
  });

  it("returns null for malformed JSON even when the brackets are present", () => {
    expect(tryParseJson("{ this is not json: [")).toBeNull();
  });

  it("accepts an array as well as an object (the search does not commit to either)", () => {
    expect(tryParseJson('["a", "b"]')).toEqual(["a", "b"]);
  });
});
