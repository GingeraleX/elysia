import { describe, expect, it } from "bun:test";
import { answerField, answerMessage, answerText } from "../../src/application/llm/model-answer";

/**
 * Reading a chat completion.
 *
 * Every model call in the app answers with `{ choices: [{ message: { … } }] }`,
 * and the reader that understands that shape lives in one place: the title
 * stage, the router, the reflection stage and the analysis transport all read
 * the same envelope, and none of them owns it.
 *
 * These cases pin what the reader does with a body that is not a chat
 * completion. It says so rather than throwing — a model that answered with
 * something else has still answered, and the caller decides what to make of
 * it — and it refuses an array where an object belongs, because a reader that
 * accepts one will happily read fields off it that were never there.
 */
describe("the message a chat completion answered with", () => {
  it("reads the message of the first choice", () => {
    const message = answerMessage({ choices: [{ message: { content: "hello" } }] });
    expect(message).toEqual({ content: "hello" });
  });

  it("refuses a body that is not a chat completion", () => {
    for (const value of [
      null,
      undefined,
      42,
      "choices",
      [],
      { choices: "no" },
      { choices: [] },
      { choices: ["no"] },
      { choices: [{}] },
      { choices: [{ message: "no" }] },
    ]) {
      expect(answerMessage(value)).toBeNull();
    }
  });

  it("refuses an array dressed as a message", () => {
    // An array is an object to `typeof`, so a reader that asks the wrong
    // question hands one back as the answer and reads fields off it that were
    // never there.
    expect(answerMessage({ choices: [{ message: [] }] })).toBeNull();
    expect(answerMessage({ choices: [[{ content: "hello" }]] })).toBeNull();
  });
});

describe("a field of the answer", () => {
  it("reads the field the model answered with", () => {
    const message = answerMessage({
      choices: [{ message: { content: "hi", reasoning_content: "weighing" } }],
    });
    expect(answerField(message, "content")).toBe("hi");
    expect(answerField(message, "reasoning_content")).toBe("weighing");
  });

  it("is empty when the field is absent or is not a string", () => {
    const message = answerMessage({ choices: [{ message: { content: 42 } }] });
    expect(answerField(message, "content")).toBe("");
    expect(answerField(message, "reasoning_content")).toBe("");
  });

  it("is empty when there is no message at all", () => {
    expect(answerField(null, "content")).toBe("");
  });
});

describe("the text a chat completion answered with", () => {
  it("is the content of the message", () => {
    expect(answerText({ choices: [{ message: { content: "hello" } }] })).toBe("hello");
  });

  it("is empty when the model answered with something else", () => {
    expect(answerText({ choices: [{ message: { reasoning_content: "weighing" } }] })).toBe("");
    expect(answerText({ error: "no" })).toBe("");
    expect(answerText(null)).toBe("");
  });
});
