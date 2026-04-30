import { WeaviateService } from "../../../src/infrastructure/weaviate/service";

/**
 * A `WeaviateService` whose methods are the ones the test provides.
 *
 * `WeaviateService` has private members, so a structural object literal is not
 * assignable to it — which is why these doubles used to be written `double as
 * unknown as WeaviateService`, asserting a forty-method class from an object
 * with four. This builds the real thing (its constructor only records the URL
 * and wires lazy repositories; nothing connects) and assigns the double's own
 * properties over it:
 *
 *   - the type is the class, so callers need no assertion;
 *   - a method the double provides is the one that runs;
 *   - a method it does not falls through to the real implementation instead of
 *     being `undefined` — a forgotten stub now fails as a network call in a
 *     test that should have stubbed it, not as a phantom that "worked".
 */
export function weaviateDouble<T extends object>(double: T): WeaviateService & T {
  return Object.assign(new WeaviateService(), double);
}
