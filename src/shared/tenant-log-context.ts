/**
 * The tenant whose activity is being logged, carried through the async chain.
 *
 * Logging is per-tenant: each admin's tenant filters its own lines at its own
 * level. But a log call sits deep inside the pipeline — extraction, embedding,
 * a model call — far from the route that knows the tenant, and there are hundreds
 * of them. Threading a tenant id through every signature would touch the whole
 * product to say one thing. An ambient context says it once, at the point the
 * tenant is resolved, and every later call in the same async chain reads it.
 *
 * `AsyncLocalStorage` is the mechanism: the store follows the asynchronous
 * execution, so an `await` in the middle of a request does not lose it, and a
 * second request running concurrently sees its own. This module owns the one
 * instance; the logger reads it, the resolution points write it.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage<string>();

/**
 * Run `fn` with `tenantId` as the ambient logging tenant, restoring the previous
 * context when it returns. The wrapped form, for a boundary that has a callback
 * to hand (a whole pipeline run, a test).
 */
export function runWithTenantLogContext<T>(tenantId: string, fn: () => T): T {
  return storage.run(tenantId, fn);
}

/**
 * Attach the tenant to the current async context going forward.
 *
 * Used where the tenant is resolved mid-request — `resolveCallerScope`, the WS
 * ingestion, a chat turn — and there is no callback to wrap: every later `await`
 * in the same chain reads it. A new request begins in a fresh context, so this
 * does not carry one request's tenant into the next. A null tenant (an owner
 * acting on the deployment itself, an unresolved scope) leaves the context as it
 * was, which is the global default the logger falls back to.
 */
export function enterTenantLogContext(tenantId: string | null | undefined): void {
  if (tenantId) storage.enterWith(tenantId);
}

/** The ambient tenant, or undefined when no tenant context is active. */
export function currentTenantLogContext(): string | undefined {
  return storage.getStore();
}
