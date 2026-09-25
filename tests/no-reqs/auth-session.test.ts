/**
 * auth-session.test.ts — whether a stored token still names a session.
 *
 * The frontend restores the token from `localStorage` on every load, so this is
 * the decision that keeps an expired session out of the workspace. It is pure
 * over injected dependencies: no HTTP, no PostgreSQL, no Weaviate.
 *
 * The rules under test:
 *   - no token, a token that does not verify, and a token whose account is gone
 *     are all the same refusal;
 *   - the role and the status come from the account row, never from the claim;
 *   - an account that is no longer APPROVED has no session, whatever its token
 *     still says.
 */

import { describe, it, expect } from "bun:test";
import {
  resolveSession,
  type SessionAccount,
  type SessionClaims,
  type SessionDeps,
} from "../../src/application/auth/session";

const MEMBER: SessionAccount = {
  id: "user-a",
  email: "member@example.com",
  name: "Member",
  role: "MEMBER",
  status: "APPROVED",
  tenantId: "tenant-a",
};

function deps(
  options: {
    /** The claims a token carries. `role` is there to prove it is not read. */
    claims?: (SessionClaims & { role?: string }) | null;
    accounts?: SessionAccount[];
  } = {},
): SessionDeps {
  const accounts = options.accounts ?? [MEMBER];
  return {
    verify: async () => {
      if (!("claims" in options)) return { userId: "user-a" };
      return options.claims ?? null;
    },
    findAccount: async (id) => accounts.find((a) => a.id === id) ?? null,
  };
}

describe("resolveSession — refusals", () => {
  it("refuses a request with no token", async () => {
    const result = await resolveSession(null, deps());
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" });
  });

  it("refuses a token that does not verify", async () => {
    const result = await resolveSession("forged", deps({ claims: null }));
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" });
  });

  it("refuses a token whose account no longer exists", async () => {
    const result = await resolveSession(
      "token",
      deps({ claims: { userId: "deleted-user" }, accounts: [MEMBER] }),
    );
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" });
  });

  it("refuses an account that is no longer approved", async () => {
    const rejected: SessionAccount = { ...MEMBER, status: "REJECTED" };
    const result = await resolveSession("token", deps({ accounts: [rejected] }));
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" });
  });

  it("refuses a pending account even though its token verifies", async () => {
    const pending: SessionAccount = { ...MEMBER, status: "PENDING" };
    const result = await resolveSession("token", deps({ accounts: [pending] }));
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" });
  });
});

describe("resolveSession — a live session", () => {
  it("answers with the account the token names", async () => {
    const result = await resolveSession("token", deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.session).toEqual({
      id: "user-a",
      email: "member@example.com",
      name: "Member",
      role: "MEMBER",
      status: "APPROVED",
      tenantId: "tenant-a",
    });
  });

  it("takes the role from the row rather than from the token", async () => {
    // The claim says OWNER; the row says MEMBER. The row is the authority.
    const result = await resolveSession(
      "token",
      deps({ claims: { userId: "user-a", role: "OWNER" } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.session.role).toBe("MEMBER");
  });

  it("reports an account without a tenant as one that has none", async () => {
    const orphan: SessionAccount = { ...MEMBER, tenantId: null };
    const result = await resolveSession("token", deps({ accounts: [orphan] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.session.tenantId).toBe(null);
  });
});
