import { describe, expect, it } from "bun:test";
import { resolveQueryCaller } from "../../src/application/chat/query-caller";
import type { ScopeDeps } from "../../src/application/tenancy/caller-scope";

const deps: ScopeDeps = {
  verify: async (token) =>
    token === "valid"
      ? { userId: "reader", email: "reader@example.test", tenantId: "forged", role: "OWNER" }
      : null,
  findUser: async (id) =>
    id === "reader" ? { id, role: "MEMBER", status: "APPROVED", tenantId: "tenant-a" } : null,
  resolveTenantForUser: async () => "tenant-a",
  showcaseTenantId: async () => "showcase",
};

describe("query caller", () => {
  it("binds an authenticated query to the verified account and tenant", async () => {
    const result = await resolveQueryCaller(
      { user_id: "reader", authorization: "Bearer valid" },
      deps,
    );
    expect(result).toMatchObject({
      ok: true,
      scope: { userId: "reader", tenantId: "tenant-a", role: "MEMBER", authenticated: true },
    });
  });

  it("rejects a forged account without a token", async () => {
    expect(await resolveQueryCaller({ user_id: "reader" }, deps)).toMatchObject({ ok: false });
  });

  it("does not downgrade invalid tokens to guest access", async () => {
    expect(
      await resolveQueryCaller({ user_id: "fingerprint", authorization: "Bearer invalid" }, deps),
    ).toMatchObject({ ok: false });
    expect(
      await resolveQueryCaller(
        { user_id: "fingerprint", authorization: "not-a-bearer-token" },
        deps,
      ),
    ).toMatchObject({ ok: false });
  });

  it("never lets an owner impersonate a different chat user", async () => {
    const ownerDeps: ScopeDeps = {
      ...deps,
      findUser: async () => ({
        id: "reader",
        role: "OWNER",
        status: "APPROVED",
        tenantId: "tenant-a",
      }),
    };
    expect(
      await resolveQueryCaller({ user_id: "other", authorization: "Bearer valid" }, ownerDeps),
    ).toMatchObject({ ok: false });
  });

  it("keeps unauthenticated fingerprints in the showcase scope", async () => {
    expect(await resolveQueryCaller({ user_id: "fingerprint" }, deps)).toMatchObject({
      ok: true,
      scope: { userId: "fingerprint", tenantId: "showcase", guest: true },
    });
  });

  it("fails closed if account lookup fails rather than treating it as a guest", async () => {
    expect(
      await resolveQueryCaller(
        { user_id: "reader" },
        {
          ...deps,
          findUser: async () => {
            throw new Error("offline");
          },
        },
      ),
    ).toMatchObject({ ok: false });
  });
});
