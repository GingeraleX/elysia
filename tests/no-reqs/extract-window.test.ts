/**
 * Text windowing, tested as arithmetic.
 *
 * The sizing rules decide whether a long file is sent whole (and truncated by the
 * model's token budget) or split. Before this module the rules were a loop inside
 * `extractLocal`, so the only way to check them was to watch a GPU produce zero
 * records.
 */
import { describe, expect, it } from "bun:test";
import { windowText } from "../../src/domain/ingestion/window";
import { defined } from "../support/narrow";

const OPTIONS = { threshold: 100, size: 40, overlap: 10 };

/** Words so the boundary walk has something to find. */
const sentence = (words: number) => Array.from({ length: words }, (_, i) => `word${i}`).join(" ");

describe("windowText", () => {
  it("returns the whole text as one window when it fits under the threshold", () => {
    expect(windowText("short text", OPTIONS)).toEqual(["short text"]);
    expect(windowText("x".repeat(100), OPTIONS)).toEqual(["x".repeat(100)]);
  });

  it("returns one empty window for empty text, never an empty array", () => {
    expect(windowText("", OPTIONS)).toEqual([""]);
  });

  it("splits long text into overlapping windows", () => {
    const text = sentence(40); // ~312 chars
    const windows = windowText(text, OPTIONS);

    expect(windows.length).toBeGreaterThan(1);
    for (const window of windows) expect(window.length).toBeLessThanOrEqual(OPTIONS.size);
  });

  it("repeats at least the overlap between consecutive windows", () => {
    const text = "abcdefghij".repeat(30); // 300 chars, no spaces to walk back to
    const windows = windowText(text, OPTIONS);

    for (let i = 1; i < windows.length; i += 1) {
      const previousEnd = defined(windows[i - 1]).slice(-OPTIONS.overlap);
      expect(defined(windows[i]).startsWith(previousEnd)).toBe(true);
    }
  });

  it("covers the whole text, so nothing at the tail is dropped", () => {
    const text = `${sentence(30)} FINAL-MARKER`;
    const windows = windowText(text, OPTIONS);
    const step = OPTIONS.size - OPTIONS.overlap;

    expect(defined(windows[windows.length - 1]).endsWith("FINAL-MARKER")).toBe(true);

    // Each window is a slice at its own offset, and together they cover every
    // character. A boundary walk-back shortens a window but never skips text.
    const covered = new Array<boolean>(text.length).fill(false);
    windows.forEach((window, index) => {
      const start = index * step;
      expect(text.slice(start, start + window.length)).toBe(window);
      for (let offset = 0; offset < window.length; offset += 1) covered[start + offset] = true;
    });
    expect(covered.every(Boolean)).toBe(true);
  });

  it("cuts at a space rather than mid-word when one is close enough", () => {
    const text = sentence(40);
    const windows = windowText(text, OPTIONS);

    // Words here are letters and digits only, so a non-final window that ends on
    // one of those was cut mid-word.
    for (const window of windows.slice(0, -1)) {
      expect(/[a-z0-9]$/.test(window)).toBe(false);
    }
  });

  it("does not walk back so far that the window loses most of its size", () => {
    // A single space at the very start followed by 79 unbroken characters: walking
    // back to that space would leave a 1-character window, so it must not.
    const options = { threshold: 10, size: 40, overlap: 5 };
    const windows = windowText(` ${"x".repeat(79)}`, options);

    expect(defined(windows[0]).length).toBeGreaterThanOrEqual(options.size * 0.8);
  });

  it("rejects sizing that would not terminate or would lose text", () => {
    expect(() => windowText("x", { threshold: 10, size: 0, overlap: 0 })).toThrow(RangeError);
    expect(() => windowText("x", { threshold: 10, size: 10, overlap: 10 })).toThrow(RangeError);
    expect(() => windowText("x", { threshold: 10, size: 10, overlap: 11 })).toThrow(RangeError);
    expect(() => windowText("x", { threshold: -1, size: 10, overlap: 1 })).toThrow(RangeError);
  });
});
