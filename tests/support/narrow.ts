/**
 * Narrowing helpers for test bodies.
 *
 * `noUncheckedIndexedAccess` is on for the whole project, so `rows[0]` and
 * `map[key]` are `T | undefined` inside a test too. Asserting on a value that
 * might not exist is exactly the case worth failing loudly for, so these helpers
 * throw with the name of what was missing instead of letting `undefined` flow
 * into an assertion that would then pass or fail for the wrong reason.
 *
 * They are deliberately not a cast: the returned value is the same type the
 * index access produced, minus `undefined`, and the check is a real runtime check.
 */

/** The element at `index` (default 0), or a thrown error naming `what`. */
export function at<T>(list: readonly T[], index = 0, what = "element"): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`expected ${what} at index ${index}, but the list has ${list.length}`);
  }
  return value;
}

/** The value for `key`, or a thrown error naming `what`. */
export function entry<T>(map: Readonly<Record<string, T>>, key: string, what = "entry"): T {
  const value = map[key];
  if (value === undefined) {
    throw new Error(`expected ${what} "${key}", but the map has: ${Object.keys(map).join(", ")}`);
  }
  return value;
}

/** `value`, or a thrown error naming `what` — for optional results of a lookup. */
export function defined<T>(value: T | null | undefined, what = "value"): T {
  if (value === undefined || value === null) {
    throw new Error(`expected ${what} to be defined`);
  }
  return value;
}
