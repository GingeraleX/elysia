/**
 * callerScope.test.ts — who a request is, before any route runs.
 *
 * Pure over injected dependencies, so every rule is assertable without HTTP,
 * PostgreSQL or Weaviate: the token contract, the role coming from the row and
 * not the claim, the OWNER exception, and the rule that makes the whole design
 * work — an unauthenticated caller's tenant is the guest scope, never the one
 * named in the path.
 */

import { describe, it, expect } from "bun:test";
import {
  resolveCallerScope,
  scopeDepsFor,
  type ScopeDeps,
  type ScopeUserRow,
} from "../../src/application/tenancy/caller-scope";
import { denialStatus } from "../../src/presentation/http/denial";
import type { JWTPayload } from "../../src/presentation/middleware/tenancy";

const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

const USER_A: ScopeUserRow = {
  id: "user-a",
  role: "MEMBER",
  status: "APPROVED",
  tenantId: TENANT_A,
};
const USER_B: ScopeUserRow = {
  id: "user-b",
  role: "ADMIN",
  status: "APPROVED",
  tenantId: TENANT_B,
};
const OWNER: ScopeUserRow = {
  id: "owner",
  role: "OWNER",
  status: "APPROVED",
  tenantId: null,
};

function deps(
  options: {
    tokenPayload?: (token: string) => Partial<JWTPayload> | null;
    users?: ScopeUserRow[];
    memberships?: Record<string, string | null>;
    showcaseThrows?: boolean;
  } = {},
): ScopeDeps {
  const users = options.users ?? [USER_A, USER_B, OWNER];
  return {
    verify: async (token) => {
      const payload = options.tokenPayload
        ? options.tokenPayload(token)
        : { userId: token, role: "MEMBER" };
      if (!payload) return null;
      // The verified payload is whatever the signer put in it; only `userId`
      // matters here, and the route-facing type wants the full shape.
      return { email: "", role: "MEMBER", ...payload } as JWTPayload;
    },
    findUser: async (id) => users.find((u) => u.id === id) ?? null,
    resolveTenantForUser: async (id) =>
      options.memberships && id in options.memberships
        ? (options.memberships[id] ?? null)
        : (users.find((u) => u.id === id)?.tenantId ?? null),
    showcaseTenantId: async () => {
      if (options.showcaseThrows) throw new Error("weaviate down");
      return SHOWCASE;
    },
  };
}

describe("production caller scope wiring", () => {
  it("does not resolve absent membership through the guest showcase fallback", async () => {
    const service = {
      getUserTenants: async () => [],
      resolveTenantForUser: async () => SHOWCASE,
      getShowcaseTenantId: async () => SHOWCASE,
    };
    const injected = deps();
    const scope = {
      ...scopeDepsFor(service),
      verify: injected.verify,
      findUser: injected.findUser,
    };
    expect(await scope.resolveTenantForUser(USER_A.id)).toBeNull();
    expect(await resolveCallerScope({ authorization: "Bearer user-a" }, scope)).toMatchObject({
      ok: true,
      scope: { tenantId: TENANT_A, authenticated: true, guest: false },
    });
    expect(await resolveCallerScope({ authorization: "Bearer owner" }, scope)).toMatchObject({
      ok: true,
      scope: { tenantId: null, authenticated: true, guest: false },
    });
    expect(await resolveCallerScope({ claimedUserId: "fingerprint" }, scope)).toMatchObject({
      ok: true,
      scope: { tenantId: SHOWCASE, authenticated: false, guest: true },
    });
  });

  it("resolves an explicit membership without consulting the guest resolver", async () => {
    const service = {
      getUserTenants: async () => [{ user_id: USER_A.id, tenant_id: TENANT_B }],
      resolveTenantForUser: async () => SHOWCASE,
      getShowcaseTenantId: async () => SHOWCASE,
    };
    expect(await scopeDepsFor(service).resolveTenantForUser(USER_A.id)).toBe(TENANT_B);
  });
});

describe("resolveCallerScope — unauthenticated callers", () => {
  it("scopes to the showcase tenant and keeps the named fingerprint as a row scope", async () => {
    const result = await resolveCallerScope({ claimedUserId: "guest-fingerprint" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.guest).toBe(true);
    expect(result.scope.authenticated).toBe(false);
    expect(result.scope.role).toBe("GUEST");
    expect(result.scope.userId).toBe("guest-fingerprint");
    expect(result.scope.tenantId).toBe(SHOWCASE);
  });

  it("never derives the tenant from the user id in the path", async () => {
    // The named id belongs to a real member of tenant A. A guest naming it must
    // be refused outright, not quietly served tenant A.
    const result = await resolveCallerScope({ claimedUserId: "user-a" }, deps());
    expect(result).toMatchObject({ ok: false, denial: "tenant_mismatch" });
  });

  it("refuses a guest naming an account even for a read", async () => {
    const result = await resolveCallerScope({ claimedUserId: "user-b", action: "read" }, deps());
    expect(result).toMatchObject({ ok: false, denial: "tenant_mismatch" });
  });

  it("reports an unresolvable tenant as null rather than defaulting to a wider scope", async () => {
    const result = await resolveCallerScope(
      { claimedUserId: "guest" },
      deps({ showcaseThrows: true }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.tenantId).toBe(null);
  });

  it("lets a guest write, but only inside the guest scope", async () => {
    const result = await resolveCallerScope({ claimedUserId: "guest", action: "write" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.tenantId).toBe(SHOWCASE);
  });
});

describe("resolveCallerScope — authentication", () => {
  it("rejects a token that does not verify instead of downgrading it to guest", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer forged", claimedUserId: "user-a" },
      deps({ tokenPayload: () => null }),
    );
    expect(result).toMatchObject({ ok: false, denial: "unauthenticated" });
  });

  it("rejects a valid token whose account no longer exists", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer gone" },
      deps({ tokenPayload: () => ({ userId: "deleted-user" }) }),
    );
    expect(result).toMatchObject({ ok: false, denial: "unauthenticated" });
  });

  it("resolves the caller's own tenant", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", claimedUserId: "user-a" },
      deps(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.authenticated).toBe(true);
    expect(result.scope.tenantId).toBe(TENANT_A);
    expect(result.scope.role).toBe("MEMBER");
  });

  it("falls back to the PostgreSQL tenant when membership does not resolve", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", claimedUserId: "user-a" },
      deps({ memberships: { "user-a": null } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.tenantId).toBe(TENANT_A);
  });

  it("allows the caller to omit the claimed id entirely", async () => {
    const result = await resolveCallerScope({ authorization: "Bearer user-a" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.userId).toBe("user-a");
    expect(result.scope.tenantId).toBe(TENANT_A);
  });
});

describe("resolveCallerScope — cross-tenant attempts", () => {
  it("refuses a member naming another user", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", claimedUserId: "user-b" },
      deps(),
    );
    expect(result).toMatchObject({ ok: false, denial: "tenant_mismatch" });
  });

  it("refuses a forged OWNER claim when the row says MEMBER", async () => {
    // Signing a token with role OWNER proves nothing: the row decides.
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", claimedUserId: "user-b" },
      deps({ tokenPayload: () => ({ userId: "user-a", role: "OWNER" }) }),
    );
    expect(result).toMatchObject({ ok: false, denial: "tenant_mismatch" });
  });

  it("lets a real OWNER act on another user, in that user's tenant", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer owner", claimedUserId: "user-b" },
      deps({ tokenPayload: () => ({ userId: "owner", role: "OWNER" }) }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.isOwner).toBe(true);
    expect(result.scope.userId).toBe("user-b");
    expect(result.scope.tenantId).toBe(TENANT_B);
  });

  it("gives an OWNER naming nobody their own resolved tenant", async () => {
    const result = await resolveCallerScope(
      { authorization: "Bearer owner" },
      deps({ memberships: { owner: SHOWCASE } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.tenantId).toBe(SHOWCASE);
  });
});

describe("resolveCallerScope — write approval", () => {
  it("refuses a PENDING account writing", async () => {
    const pending: ScopeUserRow = { ...USER_A, status: "PENDING" };
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", action: "write" },
      deps({ users: [pending] }),
    );
    expect(result).toMatchObject({ ok: false, denial: "forbidden" });
  });

  it("lets a PENDING account read", async () => {
    const pending: ScopeUserRow = { ...USER_A, status: "PENDING" };
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", action: "read" },
      deps({ users: [pending] }),
    );
    expect(result.ok).toBe(true);
  });

  it("refuses another user's write before considering approval", async () => {
    const pending: ScopeUserRow = { ...USER_A, status: "PENDING" };
    const result = await resolveCallerScope(
      { authorization: "Bearer user-a", claimedUserId: "user-b", action: "write" },
      deps({ users: [pending, USER_B] }),
    );
    expect(result).toMatchObject({ ok: false, denial: "tenant_mismatch" });
  });
});

describe("denialStatus", () => {
  it("maps denials to the status the client branches on", () => {
    expect(denialStatus("unauthenticated")).toBe(401);
    expect(denialStatus("tenant_mismatch")).toBe(403);
    expect(denialStatus("forbidden")).toBe(403);
  });
});
