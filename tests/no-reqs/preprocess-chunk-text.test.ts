import { describe, expect, it } from "bun:test";
import { chunkText } from "../../src/application/ingestion/preprocess/chunk-text";

/**
 * Characterisation for the LLM-budget chunker.
 *
 * Every extractor (PDF text, DOCX) hands its decoded text through
 * `chunkText` before the payloads reach the model, so a change here
 * silently re-shapes every document's ingestion page list. The tests
 * pin the boundary conditions — the `+2` separator allowance, the
 * trim, and the empty-input path — rather than a specific maxChars.
 */

describe("chunkText", () => {
  it("returns one chunk when the whole text fits under the budget", () => {
    expect(chunkText("one two three", 100)).toEqual(["one two three"]);
  });

  it("keeps paragraph boundaries so a chunk never starts with a blank line", () => {
    const chunks = chunkText("alpha\n\nbeta\n\ngamma", 100);
    expect(chunks).toEqual(["alpha\n\nbeta\n\ngamma"]);
  });

  it("splits at the last paragraph that still fits under the budget, allowing 2 for the separator", () => {
    // Three 12-character paragraphs joined with "\n\n". The budget is
    // 25, and the guard checks `current.length + para.length + 2 >
    // maxChars` — the `+2` reserves the "\n\n" that gets re-inserted.
    // Paragraph 1 accumulates (12). Paragraph 2 hits 12 + 12 + 2 = 26,
    // which is over 25, so the accumulator flushes with paragraph 1
    // alone and paragraph 2 starts the next chunk. Dropping the +2
    // turns this into one 26-character chunk, over the budget by one
    // separator's worth — that is the exact drift this case catches.
    const chunks = chunkText("aaaaaaaaaaaa\n\nbbbbbbbbbbbb", 25);
    expect(chunks).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
  });

  it("keeps paragraphs together when the budget already allows the separator", () => {
    // Same input, budget 26 — 12 + 12 + 2 = 26 is not greater than 26,
    // so the guard does not fire and both paragraphs land in one
    // chunk of 26 characters. Together with the case above this pins
    // the `+2` at the exact boundary.
    const chunks = chunkText("aaaaaaaaaaaa\n\nbbbbbbbbbbbb", 26);
    expect(chunks).toEqual(["aaaaaaaaaaaa\n\nbbbbbbbbbbbb"]);
    expect(chunks[0]?.length).toBe(26);
  });

  it("splits at the last paragraph that still fits under the budget", () => {
    // Three 12-character paragraphs joined with "\n\n": total 42, budget 30.
    // Paragraph 1 accumulates (12), paragraph 2 pushes it to 12+12+2 = 26
    // (still fits), paragraph 3 would push to 26+12+2 = 40 (breaks). The
    // accumulator flushes with paragraphs 1+2 and starts fresh with 3.
    const chunks = chunkText("aaaaaaaaaaaa\n\nbbbbbbbbbbbb\n\ncccccccccccc", 30);
    expect(chunks).toEqual(["aaaaaaaaaaaa\n\nbbbbbbbbbbbb", "cccccccccccc"]);
  });

  it("emits a chunk that runs over the budget when a single paragraph is itself too long", () => {
    // The loop only breaks at paragraph boundaries; an oversized single
    // paragraph is passed through untouched, and the caller (a chunked
    // PDF or DOCX payload) sends it to the model as one long prompt.
    const chunks = chunkText("x".repeat(100), 20);
    expect(chunks).toEqual(["x".repeat(100)]);
  });

  it("trims whitespace from the ENDS of every emitted chunk, not between paragraphs", () => {
    // `current.trim()` runs at push time, so leading whitespace on the
    // first paragraph and trailing whitespace on the last one are
    // stripped, but the separator between them keeps the second
    // paragraph's own leading blanks. That asymmetry is current
    // behaviour — a paragraph in the middle of a chunk is not
    // re-trimmed.
    const chunks = chunkText("  hello  \n\n  world  ", 100);
    expect(chunks).toEqual(["hello  \n\n  world"]);
  });

  it("drops empty paragraphs entirely rather than emitting zero-length chunks", () => {
    // `\n\n\n\n` splits into three empty strings; each is filtered out
    // by the final `.filter((c) => c.length > 0)`. A caller that fed
    // the result straight into `payload.length` would otherwise read a
    // 0-char first chunk.
    expect(chunkText("\n\n\n\n", 100)).toEqual([]);
  });

  it("handles an empty input as an empty result rather than a single blank chunk", () => {
    expect(chunkText("", 100)).toEqual([]);
  });

  it("splits on any run of blank lines, not exactly two newlines", () => {
    const chunks = chunkText("alpha\n\n\n\nbeta", 100);
    // `/\n\n+/` collapses three-plus newlines to one separator, so the
    // result is a single paragraph pair kept together.
    expect(chunks).toEqual(["alpha\n\nbeta"]);
  });
});
