/**
 * thinking-chain.test.ts — reading a model's thinking out of an answer.
 *
 * The rule that matters: `reasoning_content` is only a chain when the answer
 * was somewhere else. A model that answers *in* `reasoning_content` has put
 * its answer there, and summarising a decision object as if it were
 * reasoning would put the raw JSON in front of a reader as the model's
 * private thinking.
 */
import { describe, expect, it } from "bun:test";
import { chainFromMessage, thinkBlocks } from "../../src/application/trace/thinking-chain";

describe("the thinking blocks of a text", () => {
  it("reads them in order", () => {
    expect(thinkBlocks("<think>first</think>answer<think>second</think>")).toEqual([
      "first",
      "second",
    ]);
  });

  it("reads none out of a text that has none", () => {
    expect(thinkBlocks("just an answer")).toEqual([]);
  });

  it("ignores an empty block", () => {
    expect(thinkBlocks("<think>  </think>answer")).toEqual([]);
  });
});

describe("the chain a message carried", () => {
  it("is the thinking block when the answer was in the same field", () => {
    expect(chainFromMessage('<think>weighed the options</think>{"tool":"query"}', "")).toBe(
      "weighed the options",
    );
  });

  it("is the reasoning field when the answer was in the content", () => {
    expect(chainFromMessage('{"tool":"query"}', "weighed the options")).toBe("weighed the options");
  });

  it("is not the answer when the answer was in the reasoning field", () => {
    // The model answered in reasoning_content: that field is the answer, and
    // summarising it would put a decision object in front of a reader as
    // the model's thinking.
    expect(chainFromMessage("", '{"tool":"query"}')).toBe("");
  });

  it("is empty when the model thought of nothing", () => {
    expect(chainFromMessage('{"tool":"query"}', "")).toBe("");
  });

  it("holds both channels when the model used both", () => {
    expect(
      chainFromMessage('<think>weighed the options</think>{"tool":"query"}', "and then chose"),
    ).toBe("weighed the options\n\nand then chose");
  });
});
