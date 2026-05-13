/**
 * ConfigStore — a holder for configuration the process reads and an operator
 * edits.
 *
 * The point is who owns the value. A module-level `let` is reachable from every
 * importer, so a route that PATCHes it changes what a test in another file
 * reads, and the value lives as long as the module does — not as long as the
 * thing it configures. A store is an object: the composition root creates it,
 * hands it to the module that serves the configuration, and a test passes a
 * fresh one instead of mutating the process.
 *
 * Deliberately the smallest thing that can hold that promise. It is not a
 * persistence layer and not a cache: `get` is the current value, `update`
 * derives and stores the next one. Replacing the whole value is
 * `update(() => next)`, so there is no second way to write.
 */
export interface ConfigStore<T> {
  /** The current value. Treat it as owned by the store, not by the caller. */
  get(): T;
  /** Derive the next value from the current one, store it, and return it. */
  update(mutate: (current: T) => T): T;
}

/** A store over `initial`, held for as long as the object is. */
export function createConfigStore<T>(initial: T): ConfigStore<T> {
  let current = initial;
  return {
    get: () => current,
    update: (mutate) => {
      current = mutate(current);
      return current;
    },
  };
}
