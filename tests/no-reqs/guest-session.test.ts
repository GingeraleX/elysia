/**
 * guest-session.test.ts — the policy behind the "as a guest" button.
 *
 * The button hands a visitor a real session, so the questions that matter are
 * "which account may be handed out" and "when is the answer no". The visitor
 * names nothing: the account is the deployment's, and every refusal below is
 * the deployment's own configuration being wrong or absent.
 */

import { describe, it, expect } from "bun:test";
import {
  issueGuestSession,
  type GuestSessionAccount,
  type GuestSessionDeps,
} from "../../src/application/auth/guest-session";

const ACCOUNT: GuestSessionAccount = {
  id: "demo-account",
  email: "demo@example.com",
  name: "Demo",
  role: "USER",
  status: "APPROVED",
  tenantId: "tenant-demo",
};

const SHOWCASE = "tenant-demo";

function deps(overrides: Partial<GuestSessionDeps> = {}): GuestSessionDeps {
  return {
    demoAccountId: () => "demo-account",
    findAccount: async (id) => (id === ACCOUNT.id ? ACCOUNT : null),
    resolveTenantForUser: async () => SHOWCASE,
    showcaseTenantId: async () => SHOWCASE,
    sign: async (claims) => `signed:${claims.userId}:${claims.tenantId}:${claims.role}`,
    ttlSeconds: () => 3600,
    ...overrides,
  };
}

describe("issueGuestSession", () => {
  it("issues a session for the deployment's account", async () => {
    const result = await issueGuestSession(deps());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user).toEqual({
      id: "demo-account",
      email: "demo@example.com",
      name: "Demo",
      role: "USER",
      tenantId: SHOWCASE,
    });
    expect(result.token).toBe(`signed:demo-account:${SHOWCASE}:USER`);
    expect(result.expiresIn).toBe(3600);
  });

  it("signs a token that expires", async () => {
    const result = await issueGuestSession(
      deps({ sign: async (claims) => String(claims.exp) }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const exp = Number(result.token);
    expect(exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("refuses when the deployment names no account", async () => {
    const result = await issueGuestSession(deps({ demoAccountId: () => null }));

    expect(result).toEqual({ ok: false, reason: "not_configured" });
  });

  it("refuses when there is no showcase tenant", async () => {
    const result = await issueGuestSession(deps({ showcaseTenantId: async () => null }));

    expect(result).toEqual({ ok: false, reason: "not_configured" });
  });

  it("refuses when the account does not exist", async () => {
    const result = await issueGuestSession(deps({ findAccount: async () => null }));

    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses an account that is not approved", async () => {
    const result = await issueGuestSession(
      deps({ findAccount: async () => ({ ...ACCOUNT, status: "PENDING" }) }),
    );

    expect(result).toEqual({ ok: false, reason: "forbidden" });
  });

  it("refuses an account that administers its tenant", async () => {
    for (const role of ["OWNER", "ADMIN"]) {
      const result = await issueGuestSession(
        deps({ findAccount: async () => ({ ...ACCOUNT, role }) }),
      );

      expect(result).toEqual({ ok: false, reason: "forbidden" });
    }
  });

  it("refuses an account that resolves to another tenant", async () => {
    const result = await issueGuestSession(
      deps({ resolveTenantForUser: async () => "tenant-somewhere-else" }),
    );

    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses an account that resolves to no tenant", async () => {
    const result = await issueGuestSession(deps({ resolveTenantForUser: async () => null }));

    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });
});
