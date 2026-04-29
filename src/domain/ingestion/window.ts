/**
 * Text windowing for long documents.
 *
 * One completion has an output-token budget. A 73 KB JSONL export sent whole ends
 * at `finish_reason=length` and most records are never emitted at all, so long text
 * is split: each window fits a budget the model can actually finish, and the
 * overlap keeps a record that straddles a boundary complete in the window after it.
 *
 * Pure and total — same text in, same windows out, no model — so the sizing rules
 * are tested instead of being tuned by watching a GPU.
 */

export interface WindowOptions {
  /** Text at or below this length is one window: no split, no overlap. */
  threshold: number;
  /** Characters per window. */
  size: number;
  /** Characters repeated at the start of the following window. */
  overlap: number;
}

/**
 * How much of a window the word-boundary walk may give up: the split is moved back
 * to the nearest space only when the remaining window still holds this fraction.
 */
const BOUNDARY_TOLERANCE = 0.8;

/**
 * Split `text` into windows of at most `size` characters, overlapping by
 * `overlap`, when it is longer than `threshold`.
 *
 * Never returns an empty array: text that fits comes back as the single window
 * `[text]`, so a caller can iterate the result unconditionally. The last window is
 * cut at the end of the text, so nothing is dropped.
 */
export function windowText(text: string, options: WindowOptions): string[] {
  const { threshold, size, overlap } = options;

  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`window size must be a positive integer, got ${size}`);
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= size) {
    throw new RangeError(`window overlap must be an integer in [0, ${size}), got ${overlap}`);
  }
  if (!Number.isInteger(threshold) || threshold < 0) {
    throw new RangeError(`window threshold must be a non-negative integer, got ${threshold}`);
  }
  if (text.length <= threshold) return [text];

  const step = size - overlap;
  const windows: string[] = [];

  for (let offset = 0; offset < text.length; offset += step) {
    let end = Math.min(offset + size, text.length);
    if (end < text.length) {
      // Walk back to the nearest space so a word is not cut in half. Search from
      // `end - 1`: `String.slice` excludes `end`, so a space AT `end` is already the
      // first character of the next window, and counting it here made a window one
      // character longer than the size asked for.
      const boundary = text.lastIndexOf(" ", end - 1);
      if (boundary > offset + Math.floor(size * BOUNDARY_TOLERANCE)) end = boundary + 1;
    }
    windows.push(text.slice(offset, end));
    if (end >= text.length) break;
  }

  return windows;
}
