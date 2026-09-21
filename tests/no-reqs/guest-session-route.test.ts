/**
 * guest-session-route.test.ts — POST /auth/guest-session over HTTP.
 *
 * The route the "as a guest" button calls. It is public by design — a visitor
 * presses the button without a credential — so what it hands out is the whole
 * question: an account the deployment chose, a token that carries that
 * account's claims, and a plain refusal when the deployment has no demo
 * account to give.
 *
 * The account repository is replaced by a module mock (the pattern
 * `auth-session-route.test.ts` uses), so no PostgreSQL is needed; Weaviate is a
 * double that answers the two lookups the policy makes.
 */

import { describe, it, expect, beforeAll, afterAll, mock } from "bun:test";
import { jwtVerify } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
// Type-only: the module itself is imported below, after the prisma mock is in
// place, because a runtime import here would bind the real repository.
import type { createAuthRoutes } from "../../src/presentation/routes/auth";

const SECRET = "guest-session-route-secret-at-least-32-chars";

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
  id: "demo-account",
  email: "demo@example.com",
  passwordHash: "hash",
  name: "Demo",
  tenantId: "tenant-demo",
  role: "USER",
  status: "APPROVED",
  approvedAt: null,
  approvedBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

const ACCOUNTS: AccountRow[] = [
  ACCOUNT(),
  ACCOUNT({ id: "demo-owner", email: "owner@example.com", role: "OWNER" }),
  ACCOUNT({ id: "demo-pending", email: "pending@example.com", status: "PENDING" }),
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

const SHOWCASE = "tenant-demo";

// type-suppression-ok: the route asks the client these two things and nothing else
const service = {
  getShowcaseTenantId: async () => SHOWCASE,
  resolveTenantForUser: async () => SHOWCASE,
} as unknown as WeaviateService;

type AuthRoutes = typeof createAuthRoutes;

let authRoutes: AuthRoutes;

beforeAll(async () => {
  authRoutes = (await import("../../src/presentation/routes/auth")).createAuthRoutes;
});

afterAll(() => {
  mock.restore();
  delete process.env.GUEST_DEMO_ACCOUNT_ID;
});

function guestSessionApp(): DecoratedApp {
  const app = createBase(SECRET);
  authRoutes(app, service);
  return app;
}

const post = (app: DecoratedApp) =>
  app.handle(
    new Request("http://test.local/auth/guest-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
  );

describe("POST /auth/guest-session", () => {
  it("answers 'not configured' when the deployment names no demo account", async () => {
    delete process.env.GUEST_DEMO_ACCOUNT_ID;
    const res = await post(guestSessionApp());

    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe("not_configured");
  });

  it("issues a token that names the demo account", async () => {
    process.env.GUEST_DEMO_ACCOUNT_ID = "demo-account";
    const res = await post(guestSessionApp());

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      access_token: string;
      user: { id: string; email: string; role: string; tenantId: string };
    };
    expect(body.success).toBe(true);
    expect(body.user).toMatchObject({
      id: "demo-account",
      email: "demo@example.com",
      role: "USER",
      tenantId: SHOWCASE,
    });

    const verified = await jwtVerify(body.access_token, new TextEncoder().encode(SECRET));
    expect(verified.payload.userId).toBe("demo-account");
    expect(verified.payload.tenantId).toBe(SHOWCASE);
    expect(verified.payload.role).toBe("USER");
    expect(verified.payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("refuses an account that administers its tenant", async () => {
    process.env.GUEST_DEMO_ACCOUNT_ID = "demo-owner";
    const res = await post(guestSessionApp());

    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe("forbidden");
  });

  it("refuses an account that is not approved", async () => {
    process.env.GUEST_DEMO_ACCOUNT_ID = "demo-pending";
    const res = await post(guestSessionApp());

    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe("forbidden");
  });

  it("answers 'unavailable' when the account does not exist", async () => {
    process.env.GUEST_DEMO_ACCOUNT_ID = "demo-gone";
    const res = await post(guestSessionApp());

    expect(res.status).toBe(503);
    expect(((await res.json()) as { reason: string }).reason).toBe("unavailable");
  });
});
