/**
 * tenancy.test.ts — token verification and the role guards.
 *
 * Offline: verification is pure crypto over a secret in the environment, so the
 * properties that matter — a token from another signer is refused, an expired
 * token is refused, a guest is never authorized — are all assertable without a
 * server.
 *
 * These matter beyond the middleware itself: `/audit/raw` trusts `verifyToken`
 * as its only proof that the caller is who they claim, which is why a forged
 * token carrying `role: "OWNER"` must resolve to nothing.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { SignJWT } from "jose";
import {
  extractToken,
  verifyToken,
  requireAuth,
  requireTenant,
  requireAdmin,
  requireOwner,
  type TenantContext,
} from "../../src/presentation/middleware/tenancy";

const SECRET = "test-secret-that-is-at-least-32-chars-long";
const OTHER_SECRET = "a-different-secret-also-long-enough-to-sign";

async function sign(
  payload: Record<string, unknown>,
  options: { secret?: string; expiresIn?: string } = {},
): Promise<string> {
  const secret = options.secret ?? SECRET;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "1h")
    .sign(new TextEncoder().encode(secret));
}

let previousSecret: string | undefined;

beforeEach(() => {
  previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = SECRET;
});

afterEach(() => {
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

describe("extractToken", () => {
  it("reads a bearer token", () => {
    expect(extractToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
  });

  it("returns null for a missing or foreign scheme", () => {
    for (const header of [undefined, "", "abc.def.ghi", "Basic dXNlcjpwYXNz"]) {
      expect(extractToken(header)).toBeNull();
    }
  });
});

describe("verifyToken", () => {
  it("returns the payload for a token this deployment signed", async () => {
    const token = await sign({
      userId: "u-1",
      email: "a@b.c",
      tenantId: "tenant-a",
      role: "USER",
    });
    const payload = await verifyToken(token);
    expect(payload?.userId).toBe("u-1");
    expect(payload?.tenantId).toBe("tenant-a");
    expect(payload?.role).toBe("USER");
  });

  it("refuses a token whose claims are not the ones this service issues", async () => {
    // Signed with our secret, but nothing `routes/auth.ts` would ever write: no
    // `userId`, no `email`, a numeric role. The old cast returned this as a
    // payload, so the middleware built a session with `userId: undefined`.
    const token = await sign({ sub: "u-1", role: 7 });
    expect(await verifyToken(token)).toBeNull();
  });

  it("refuses an empty userId rather than authenticating as nobody", async () => {
    const token = await sign({ userId: "", email: "a@b.c", role: "USER" });
    expect(await verifyToken(token)).toBeNull();
  });

  it("refuses a tenantId that is not a string", async () => {
    const token = await sign({ userId: "u-1", email: "a@b.c", tenantId: 42, role: "USER" });
    expect(await verifyToken(token)).toBeNull();
  });

  it("reads a null tenantId as no tenant", async () => {
    // `auth.ts` signs `tenantId: primaryTenantId`, null for an account that has
    // no tenant yet. That is a valid session with no tenant, not an invalid one.
    const token = await sign({ userId: "u-1", email: "a@b.c", tenantId: null, role: "USER" });
    const payload = await verifyToken(token);
    expect(payload?.userId).toBe("u-1");
    expect(payload?.tenantId).toBeUndefined();
  });

  it("refuses a token signed with a different secret, whatever it claims", async () => {
    const forged = await sign(
      { userId: "attacker", role: "OWNER", tenantId: "tenant-b" },
      { secret: OTHER_SECRET },
    );
    expect(await verifyToken(forged)).toBeNull();
  });

  it("refuses an expired token", async () => {
    const expired = await new SignJWT({ userId: "u-1", role: "USER" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(new TextEncoder().encode(SECRET));
    expect(await verifyToken(expired)).toBeNull();
  });

  it("refuses an unsigned (alg: none) token", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ userId: "attacker", role: "OWNER" })).toString(
      "base64url",
    );
    expect(await verifyToken(`${header}.${body}.`)).toBeNull();
  });

  it("refuses everything when no secret is configured", async () => {
    const token = await sign({ userId: "u-1", role: "USER" });
    delete process.env.JWT_SECRET;
    expect(await verifyToken(token)).toBeNull();
  });
});

describe("role guards", () => {
  const guest: TenantContext = { role: "GUEST", isGuest: true };
  const member: TenantContext = {
    userId: "u-1",
    tenantId: "tenant-a",
    role: "USER",
    isGuest: false,
  };
  const admin: TenantContext = { ...member, role: "ADMIN" };
  const owner: TenantContext = { ...member, role: "OWNER", tenantId: "tenant-owner" };

  it("requireAuth refuses a guest and admits a signed-in caller", () => {
    expect(() => requireAuth(guest)).toThrow();
    expect(() => requireAuth(member)).not.toThrow();
  });

  it("requireTenant pins a member to their own tenant and lets an OWNER cross", () => {
    expect(() => requireTenant(member, "tenant-a")).not.toThrow();
    expect(() => requireTenant(member, "tenant-b")).toThrow();
    expect(() => requireTenant(owner, "tenant-b")).not.toThrow();
    expect(() => requireTenant(guest, "tenant-a")).toThrow();
  });

  it("requireAdmin admits ADMIN and OWNER only", () => {
    expect(() => requireAdmin(member)).toThrow();
    expect(() => requireAdmin(admin)).not.toThrow();
    expect(() => requireAdmin(owner)).not.toThrow();
    expect(() => requireAdmin(guest)).toThrow();
  });

  it("requireOwner admits OWNER only", () => {
    expect(() => requireOwner(admin)).toThrow();
    expect(() => requireOwner(owner)).not.toThrow();
    expect(() => requireOwner(guest)).toThrow();
  });
});
