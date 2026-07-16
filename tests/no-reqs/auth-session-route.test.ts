/**
 * auth-session-route.test.ts — GET /auth/session over HTTP.
 *
 * The route the frontend calls before it shows the workspace. It has to answer
 * three things correctly: a token that does not verify is a refusal, a token
 * whose account is gone or unapproved is a refusal, and a live session is
 * described by the account row rather than by the token.
 *
 * The account repository is replaced by a module mock (the pattern
 * `route-isolation.test.ts` uses), so no PostgreSQL is needed; Weaviate is not
 * mocked because the session route never touches it.
 */

import { describe, it, expect, beforeAll, afterAll, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
// Type-only: the module itself is imported below, after the prisma mock is in
// place, because a runtime import here would bind the real repository.
import type { createAuthRoutes } from "../../src/presentation/routes/auth";

const SECRET = "auth-session-route-secret-at-least-32-chars";
const OTHER_SECRET = "auth-session-other-secret-at-least-32-chars";

interface AccountRow {
  id: string;
  email: string;
  passwordHash: string;
  name: string | null;
  tenantId: string | null;
  role: string;
  status: string;
  approvedAt: Date | null;
  approvedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ACCOUNT = (overrides: Partial<AccountRow> = {}): AccountRow => ({
  id: "user-a",
  email: "member@example.com",
  passwordHash: "hash",
  name: "Member",
  tenantId: "tenant-a",
  role: "MEMBER",
  status: "APPROVED",
  approvedAt: null,
  approvedBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

const ACCOUNTS: AccountRow[] = [
  ACCOUNT(),
  ACCOUNT({ id: "user-pending", email: "pending@example.com", status: "PENDING" }),
];

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        ACCOUNTS.find((a) => a.id === where.id) ?? null,
      findMany: async () => ACCOUNTS,
    },
  },
}));

/**
 * The session route reads PostgreSQL, not Weaviate. The auth factory still
 * asks for the data-layer port because registration and login write to it, so
 * this double is empty on purpose: a call into it would throw, which is what a
 * session check must never do.
 */
const service = {} as WeaviateService;

type AuthRoutes = typeof createAuthRoutes;

let authRoutes: AuthRoutes;

beforeAll(async () => {
  authRoutes = (await import("../../src/presentation/routes/auth")).createAuthRoutes;
});

afterAll(() => {
  mock.restore();
});

function sessionApp(): DecoratedApp {
  // The factory mounts onto the app it is handed and returns the same chain,
  // so the base app is what the request goes through — the pattern
  // `route-isolation.test.ts` uses for every factory it mounts.
  const app = createBase(SECRET);
  authRoutes(app, service);
  return app;
}

async function signedToken(
  claims: Record<string, unknown>,
  options: { secret?: string; expiresIn?: string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(options.expiresIn ?? "1h")
    .sign(new TextEncoder().encode(options.secret ?? SECRET));
}

const get = (app: DecoratedApp, headers: Record<string, string> = {}) =>
  app.handle(new Request("http://test.local/auth/session", { method: "GET", headers }));

describe("GET /auth/session", () => {
  it("refuses a request with no token", async () => {
    const res = await get(sessionApp());
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("unauthenticated");
  });

  it("refuses a token signed with another secret", async () => {
    const token = await signedToken(
      { userId: "user-a", email: "member@example.com", role: "MEMBER" },
      { secret: OTHER_SECRET },
    );
    const res = await get(sessionApp(), { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("unauthenticated");
  });

  it("refuses an expired token", async () => {
    const token = await signedToken(
      { userId: "user-a", email: "member@example.com", role: "MEMBER" },
      { expiresIn: "-1h" },
    );
    const res = await get(sessionApp(), { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
  });

  it("refuses a token whose account no longer exists", async () => {
    const token = await signedToken({
      userId: "user-gone",
      email: "gone@example.com",
      role: "MEMBER",
    });
    const res = await get(sessionApp(), { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
  });

  it("refuses an account that is no longer approved", async () => {
    const token = await signedToken({
      userId: "user-pending",
      email: "pending@example.com",
      role: "MEMBER",
    });
    const res = await get(sessionApp(), { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
  });

  it("answers with the account the token names", async () => {
    const token = await signedToken({
      userId: "user-a",
      email: "member@example.com",
      role: "MEMBER",
    });
    const res = await get(sessionApp(), { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      user: { id: string; email: string; role: string; tenantId: string | null };
    };
    expect(body.success).toBe(true);
    expect(body.user).toMatchObject({
      id: "user-a",
      email: "member@example.com",
      role: "MEMBER",
      tenantId: "tenant-a",
    });
  });

  it("describes the session by the account row, not by the token's claim", async () => {
    const token = await signedToken({
      userId: "user-a",
      email: "member@example.com",
      role: "OWNER",
    });
    const res = await get(sessionApp(), { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { role: string } };
    expect(body.user.role).toBe("MEMBER");
  });
});
