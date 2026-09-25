/**
 * The caller a config route test reads as.
 *
 * The config routes resolve the tenant from the credential, so a suite that
 * mounts one and calls it anonymously is a guest: it reaches the showcase
 * scope, not the tenant whose config the test planted — and its assertions
 * about that config pass without ever reading it.
 *
 * This is the scope double the route factories accept, for the suites whose
 * subject is what a response carries rather than who may ask for it. The
 * suites that are about the guard itself wire the real one.
 */
import type { ScopeDeps } from "../../src/application/tenancy/caller-scope";

/**
 * A signed-in member of `tenantId`, naming themselves.
 *
 * `verify` accepts any token, so the header below is a placeholder rather than
 * a signature: what is stubbed is the authority the guard consults, not the
 * cryptography. Every other identity reads as no account at all, which keeps a
 * guest case in the same suite honest.
 */
export function memberOf(tenantId: string, userId = "user-1"): ScopeDeps {
  const row = { id: userId, role: "MEMBER", status: "APPROVED", tenantId };
  return {
    verify: async () => ({ userId, email: `${userId}@example.test`, role: "MEMBER" }),
    findUser: async (id) => (id === userId ? row : null),
    resolveTenantForUser: async (id) => (id === userId ? tenantId : null),
    showcaseTenantId: async () => null,
  };
}

/** The credential {@link memberOf} verifies. */
export const MEMBER_HEADERS = { authorization: "Bearer test" };
