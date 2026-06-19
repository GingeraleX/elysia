/**
 * `typeof fetch` doubles for the model endpoint.
 *
 * A bare arrow function is not a `fetch`: the type carries `preconnect`, which
 * an arrow does not have, and that is the only reason these stubs used to be
 * written `(…) as unknown as typeof fetch`. Attaching the missing member makes
 * the value a real `typeof fetch`, so `spyOn(globalThis, "fetch")` receives the
 * type it declares instead of an assertion.
 */
export function fetchStub(
  handle: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(handle, { preconnect: () => {} });
}
