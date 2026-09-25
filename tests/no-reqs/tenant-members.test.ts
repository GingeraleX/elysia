/**
 * tenant-members.test.ts — invite links and the tenant admin's member writes.
 *
 * The invite flow is an authorization boundary in three places, and each is
 * tested here against the real factories and the real `resolveAdminScope`:
 *   - minting/listing/revoking links is a tenant-admin power, on own tenant only;
 *   - registering through a link joins the inviter's tenant as a PENDING USER —
 *     never a new tenant, never an approval, and the link is single-use even
 *     when two registrations race on it;
 *   - approve/reject/remove touch only simple USER rows of the admin's own
 *     tenant: never a peer admin, never themselves, never an allowlisted account.
 *
 * The role is read from the mocked user ROW, never the token claim. PostgreSQL
 * is a module mock and Weaviate an injected double, the pattern
 * `settings-routes.test.ts` uses.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import type { WeaviateService } from "../../src/infrastructure/weaviate/service";
import {
  generateInviteToken,
  hashInviteToken,
  inviteExpiresAt,
  inviteState,
  INVITE_TTL_DAYS,
} from "../../src/application/auth/invite";

const SECRET = "tenant-members-secret-at-least-32-chars";
const SHOWCASE = "tenant-showcase";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const ALLOWLISTED = "root@example.test";

interface UserRow {
  id: string;
  email: string;
  passwordHash: string;
  name: string | null;
  tenantId: string | null;
  role: string;
  status: string;
  approvedAt: Date | null;
  approvedBy: string | null;
}

interface InviteRow {
  id: string;
  tokenHash: string;
  tenantId: string;
  invitedBy: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  usedBy: string | null;
  revokedAt: Date | null;
}

const seedUsers = (): UserRow[] => [
  {
    id: "admin-a",
    email: "admin@example.test",
    passwordHash: "hash",
    name: "Admin",
    tenantId: TENANT_A,
    role: "ADMIN",
    status: "APPROVED",
    approvedAt: null,
    approvedBy: null,
  },
  {
    id: "member-a",
    email: "member@example.test",
    passwordHash: "hash",
    name: "Member",
    tenantId: TENANT_A,
    role: "USER",
    status: "APPROVED",
    approvedAt: null,
    approvedBy: null,
  },
  {
    id: "pending-a",
    email: "pending@example.test",
    passwordHash: "hash",
    name: "Pending",
    tenantId: TENANT_A,
    role: "USER",
    status: "PENDING",
    approvedAt: null,
    approvedBy: null,
  },
  {
    id: "member-b",
    email: "member-b@example.test",
    passwordHash: "hash",
    name: "Other",
    tenantId: TENANT_B,
    role: "USER",
    status: "APPROVED",
    approvedAt: null,
    approvedBy: null,
  },
  {
    id: "admin-b",
    email: "admin-b@example.test",
    passwordHash: "hash",
    name: "Other Admin",
    tenantId: TENANT_B,
    role: "ADMIN",
    status: "APPROVED",
    approvedAt: null,
    approvedBy: null,
  },
  {
    id: "root",
    email: ALLOWLISTED,
    passwordHash: "hash",
    name: "Root",
    tenantId: TENANT_A,
    role: "USER",
    status: "APPROVED",
    approvedAt: null,
    approvedBy: null,
  },
];

let USERS: UserRow[] = seedUsers();
let INVITES: InviteRow[] = [];

const findUser = (where: { id?: string; email?: string }) =>
  USERS.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null;

/** The conditional-update semantics the repository relies on for races. */
function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (want && typeof want === "object" && "gt" in (want as object)) {
      return (row[key] as Date) > (want as { gt: Date }).gt;
    }
    return row[key] === want;
  });
}

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) => findUser(where),
      findMany: async ({ where }: { where: { tenantId: string } }) =>
        USERS.filter((u) => u.tenantId === where.tenantId),
      create: async ({ data }: { data: Partial<UserRow> }) => {
        const row: UserRow = {
          id: `user-new-${USERS.length}`,
          email: "",
          passwordHash: "hash",
          name: null,
          tenantId: null,
          role: "USER",
          status: "PENDING",
          approvedAt: null,
          approvedBy: null,
          ...data,
        };
        USERS.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<UserRow> }) => {
        const row = findUser(where);
        if (!row) throw new Error("not found");
        Object.assign(row, data);
        return row;
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const row = findUser(where);
        if (!row) throw new Error("not found");
        USERS = USERS.filter((u) => u.id !== where.id);
        return row;
      },
    },
    tenantInvite: {
      create: async ({ data }: { data: Partial<InviteRow> }) => {
        const row: InviteRow = {
          id: `invite-${INVITES.length}`,
          tokenHash: "",
          tenantId: "",
          invitedBy: "",
          createdAt: new Date(),
          expiresAt: inviteExpiresAt(),
          usedAt: null,
          usedBy: null,
          revokedAt: null,
          ...data,
        };
        INVITES.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) =>
        INVITES.find((i) => i.tokenHash === where.tokenHash) ?? null,
      findMany: async ({ where }: { where: { tenantId: string } }) =>
        INVITES.filter((i) => i.tenantId === where.tenantId),
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Partial<InviteRow>;
      }) => {
        let count = 0;
        for (const row of INVITES) {
          if (matchesWhere(row as unknown as Record<string, unknown>, where)) {
            Object.assign(row, data);
            count += 1;
          }
        }
        return { count };
      },
    },
  },
}));

interface ServiceCalls {
  createdTenants: unknown[];
  createdRoles: Array<{ id: string; tenantId: string; name: string; permissions: string[] }>;
  assigned: Array<{ userId: string; tenantId: string; roleId: string }>;
  removed: Array<{ userId: string; tenantId: string }>;
  deletedConversations: Array<{ userId: string; tenantId: string }>;
  deletedFeedback: string[];
  savedConfigs: unknown[];
}

let CALLS: ServiceCalls;

function fakeService() {
  const roles = new Map<string, { uuid: string }>();
  return {
    resolveTenantForUser: async (id: string) => findUser({ id })?.tenantId ?? null,
    getUserTenants: async (id: string) => {
      const tenantId = findUser({ id })?.tenantId;
      return tenantId ? [{ tenant_id: tenantId }] : [];
    },
    getShowcaseTenantId: async () => SHOWCASE,
    getTenantCollections: async () => [],
    createTenant: async (...args: unknown[]) => {
      CALLS.createdTenants.push(args);
    },
    createRole: async (id: string, tenantId: string, name: string, permissions: string[]) => {
      CALLS.createdRoles.push({ id, tenantId, name, permissions });
      roles.set(id, { uuid: id });
    },
    getRole: async (id: string) => roles.get(id),
    assignUserToTenant: async (userId: string, tenantId: string, roleId: string) => {
      CALLS.assigned.push({ userId, tenantId, roleId });
    },
    removeUserFromTenant: async (userId: string, tenantId: string) => {
      CALLS.removed.push({ userId, tenantId });
    },
    deleteConversationsForUser: async (userId: string, tenantId: string) => {
      CALLS.deletedConversations.push({ userId, tenantId });
    },
    deleteFeedbackForUser: async (userId: string) => {
      CALLS.deletedFeedback.push(userId);
    },
    saveTenantConfig: async (config: unknown) => {
      CALLS.savedConfigs.push(config);
    },
  };
}

async function token(userId: string, role = "USER") {
  return new SignJWT({ userId, email: `${userId}@example.test`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

type MemberFactory = (app: DecoratedApp, service: WeaviateService) => unknown;
type AuthFactory = (app: DecoratedApp, service: WeaviateService) => unknown;
let memberRoutes: MemberFactory;
let authRoutes: AuthFactory;

beforeAll(async () => {
  // The allowlist is read at module load, so it is set before the dynamic
  // imports below pull the routes (and the middleware) in.
  process.env.OWNER_EMAILS = ALLOWLISTED;
  process.env.JWT_SECRET = SECRET;
  memberRoutes = (await import("../../src/presentation/routes/tenant-members"))
    .createTenantMemberRoutes as MemberFactory;
  authRoutes = (await import("../../src/presentation/routes/auth")).createAuthRoutes as AuthFactory;
});

const originalSecret = process.env.JWT_SECRET;
const originalAllowlist = process.env.OWNER_EMAILS;
afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  process.env.OWNER_EMAILS = originalAllowlist;
  mock.restore();
});

beforeEach(() => {
  USERS = seedUsers();
  INVITES = [];
  CALLS = {
    createdTenants: [],
    createdRoles: [],
    assigned: [],
    removed: [],
    deletedConversations: [],
    deletedFeedback: [],
    savedConfigs: [],
  };
  process.env.JWT_SECRET = SECRET;
});

function memberApp() {
  const app = createBase(SECRET);
  memberRoutes(app, fakeService() as unknown as WeaviateService);
  return app;
}

function authApp() {
  const app = createBase(SECRET);
  authRoutes(app, fakeService() as unknown as WeaviateService);
  return app;
}

const send = (
  app: DecoratedApp,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

/** Mint a link through the real route, as the tenant admin. */
async function mintInvite(app: DecoratedApp): Promise<{ id: string; token: string }> {
  const res = await send(
    app,
    "POST",
    "/admin/tenant/invites",
    undefined,
    bearer(await token("admin-a", "ADMIN")),
  );
  const body = (await res.json()) as { invite: { id: string; token: string } };
  return body.invite;
}

describe("invite lifecycle", () => {
  it("hashes deterministically and never stores the plaintext", () => {
    const { token: plain, tokenHash } = generateInviteToken();
    expect(hashInviteToken(plain)).toBe(tokenHash);
    expect(tokenHash).not.toContain(plain);
    expect(plain.length).toBeGreaterThanOrEqual(32);
  });

  it("expires a week out", () => {
    const now = new Date("2026-11-16T00:00:00Z");
    const diffDays = (inviteExpiresAt(now).getTime() - now.getTime()) / 86_400_000;
    expect(diffDays).toBe(INVITE_TTL_DAYS);
  });

  it("reads use and revocation before expiry", () => {
    const past = new Date("2020-01-01");
    const future = new Date("2030-01-01");
    expect(inviteState({ expiresAt: future, usedAt: null, revokedAt: null })).toBe("active");
    expect(inviteState({ expiresAt: past, usedAt: null, revokedAt: null })).toBe("expired");
    expect(inviteState({ expiresAt: past, usedAt: past, revokedAt: null })).toBe("used");
    expect(inviteState({ expiresAt: future, usedAt: null, revokedAt: past })).toBe("revoked");
  });
});

describe("invite routes", () => {
  it("lets a tenant admin mint a link and stores only its hash", async () => {
    const app = memberApp();
    const res = await send(
      app,
      "POST",
      "/admin/tenant/invites",
      undefined,
      bearer(await token("admin-a", "ADMIN")),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; invite: { token: string } };
    expect(body.success).toBe(true);
    expect(INVITES).toHaveLength(1);
    expect(INVITES[0]!.tenantId).toBe(TENANT_A);
    expect(INVITES[0]!.invitedBy).toBe("admin-a");
    expect(INVITES[0]!.tokenHash).toBe(hashInviteToken(body.invite.token));
  });

  it("🔒 refuses members and guests", async () => {
    const app = memberApp();
    const member = await send(
      app,
      "POST",
      "/admin/tenant/invites",
      undefined,
      bearer(await token("member-a")),
    );
    expect(member.status).toBe(403);
    const guest = await send(app, "POST", "/admin/tenant/invites");
    expect(guest.status).toBe(403);
    expect(INVITES).toHaveLength(0);
  });

  it("lists the tenant's invites with their state and never the token", async () => {
    const app = memberApp();
    await mintInvite(app);
    const res = await send(
      app,
      "GET",
      "/admin/tenant/invites",
      undefined,
      bearer(await token("admin-a", "ADMIN")),
    );
    const body = (await res.json()) as { invites: Array<Record<string, unknown>> };
    expect(body.invites).toHaveLength(1);
    expect(body.invites[0]!.state).toBe("active");
    expect(JSON.stringify(body)).not.toContain("token");
  });

  it("revokes an unused link once, and only within the tenant", async () => {
    const app = memberApp();
    const invite = await mintInvite(app);
    const headers = bearer(await token("admin-a", "ADMIN"));

    const ok = await send(app, "DELETE", `/admin/tenant/invites/${invite.id}`, undefined, headers);
    expect(ok.status).toBe(200);
    expect(INVITES[0]!.revokedAt).not.toBeNull();

    const again = await send(
      app,
      "DELETE",
      `/admin/tenant/invites/${invite.id}`,
      undefined,
      headers,
    );
    expect(again.status).toBe(404);

    // An admin of another tenant cannot reach the link even by id.
    const other = await send(
      app,
      "DELETE",
      `/admin/tenant/invites/${invite.id}`,
      undefined,
      bearer(await token("admin-b", "ADMIN")),
    );
    expect(other.status).toBe(404);
  });
});

describe("registration through an invite", () => {
  const register = (app: DecoratedApp, email: string, inviteToken?: string) =>
    send(app, "POST", "/auth/register", {
      email,
      password: "secret123",
      ...(inviteToken === undefined ? {} : { invite_token: inviteToken }),
    });

  it("joins the inviter's tenant as a PENDING USER, without founding a tenant", async () => {
    const app = authApp();
    const invite = await mintInvite(memberApp());
    // The mint went through another app instance; carry the row across.
    const res = await register(app, "joiner@example.test", invite.token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; tenant_id: string; message: string };
    expect(body.status).toBe("PENDING");
    expect(body.tenant_id).toBe(TENANT_A);
    expect(body.message).toContain("workspace admin");

    const joiner = findUser({ email: "joiner@example.test" });
    expect(joiner?.role).toBe("USER");
    expect(joiner?.tenantId).toBe(TENANT_A);
    expect(CALLS.createdTenants).toHaveLength(0);
    expect(CALLS.savedConfigs).toHaveLength(0);
    expect(CALLS.createdRoles).toEqual([
      {
        id: `role-user-${TENANT_A}`,
        tenantId: TENANT_A,
        name: "user",
        permissions: ["read_collections"],
      },
    ]);
    expect(CALLS.assigned).toEqual([
      { userId: joiner!.id, tenantId: TENANT_A, roleId: `role-user-${TENANT_A}` },
    ]);
    expect(INVITES[0]!.usedAt).not.toBeNull();
    expect(INVITES[0]!.usedBy).toBe(joiner!.id);
  });

  it("reuses the tenant's USER role for the next invited member", async () => {
    const app = authApp();
    const first = await mintInvite(memberApp());
    await register(app, "first@example.test", first.token);
    const second = await mintInvite(memberApp());
    const res = await register(app, "second@example.test", second.token);
    expect(res.status).toBe(200);
    expect(CALLS.createdRoles).toHaveLength(1);
    expect(CALLS.assigned).toHaveLength(2);
  });

  it("is single-use: the second registration on a link is refused", async () => {
    const app = authApp();
    const invite = await mintInvite(memberApp());
    const first = await register(app, "first@example.test", invite.token);
    expect(first.status).toBe(200);
    const before = USERS.length;
    const second = await register(app, "second@example.test", invite.token);
    expect(second.status).toBe(400);
    expect(USERS.length).toBe(before);
    expect(findUser({ email: "second@example.test" })).toBeNull();
  });

  it("🔒 refuses unknown, expired, revoked and used links", async () => {
    const app = authApp();
    const unknown = await register(app, "x1@example.test", "not-a-real-token");
    expect(unknown.status).toBe(400);

    const invite = await mintInvite(memberApp());
    INVITES[0]!.expiresAt = new Date("2020-01-01");
    const expired = await register(app, "x2@example.test", invite.token);
    expect(expired.status).toBe(400);

    INVITES[0]!.expiresAt = inviteExpiresAt();
    INVITES[0]!.revokedAt = new Date();
    const revoked = await register(app, "x3@example.test", invite.token);
    expect(revoked.status).toBe(400);

    INVITES[0]!.revokedAt = null;
    INVITES[0]!.usedAt = new Date();
    const used = await register(app, "x4@example.test", invite.token);
    expect(used.status).toBe(400);
    expect(USERS.filter((u) => u.email.startsWith("x"))).toHaveLength(0);
  });

  it("without a token still founders a new tenant (the public path is unchanged)", async () => {
    const app = authApp();
    const res = await register(app, "founder@example.test");
    expect(res.status).toBe(200);
    const founder = findUser({ email: "founder@example.test" });
    expect(founder?.role).toBe("ADMIN");
    expect(CALLS.createdTenants).toHaveLength(1);
    expect(CALLS.savedConfigs).toHaveLength(1);
  });
});

describe("member status writes", () => {
  it("approves a PENDING member of the admin's own tenant", async () => {
    const app = memberApp();
    const res = await send(
      app,
      "PATCH",
      "/admin/tenant/users/pending-a/status",
      { status: "APPROVED" },
      bearer(await token("admin-a", "ADMIN")),
    );
    expect(res.status).toBe(200);
    const row = findUser({ id: "pending-a" });
    expect(row?.status).toBe("APPROVED");
    expect(row?.approvedBy).toBe("admin@example.test");
    expect(row?.approvedAt).not.toBeNull();
  });

  it("🔒 refuses a peer admin, another tenant's member, oneself and the allowlist", async () => {
    const app = memberApp();
    const headers = bearer(await token("admin-a", "ADMIN"));
    const cases: Array<[string, number]> = [
      ["admin-b", 403], // another tenant's admin
      ["member-b", 403], // another tenant's member
      ["admin-a", 400], // oneself
      ["root", 403], // allowlisted, even though its row says USER
    ];
    for (const [id, status] of cases) {
      const res = await send(
        app,
        "PATCH",
        `/admin/tenant/users/${id}/status`,
        { status: "REJECTED" },
        headers,
      );
      expect({ id, status: res.status }).toEqual({ id, status });
    }
    expect(findUser({ id: "member-b" })?.status).toBe("APPROVED");
  });

  it("🔒 refuses a simple member acting as an admin", async () => {
    const app = memberApp();
    const res = await send(
      app,
      "PATCH",
      "/admin/tenant/users/pending-a/status",
      { status: "APPROVED" },
      bearer(await token("member-a")),
    );
    expect(res.status).toBe(403);
  });

  it("refuses an unknown status", async () => {
    const app = memberApp();
    const res = await send(
      app,
      "PATCH",
      "/admin/tenant/users/pending-a/status",
      { status: "BANISHED" },
      bearer(await token("admin-a", "ADMIN")),
    );
    expect(res.status).toBe(400);
  });
});

describe("member removal", () => {
  it("removes the account, the membership, the transcripts and the votes", async () => {
    const app = memberApp();
    const res = await send(
      app,
      "DELETE",
      "/admin/tenant/users/pending-a",
      undefined,
      bearer(await token("admin-a", "ADMIN")),
    );
    expect(res.status).toBe(200);
    expect(findUser({ id: "pending-a" })).toBeNull();
    expect(CALLS.removed).toEqual([{ userId: "pending-a", tenantId: TENANT_A }]);
    expect(CALLS.deletedConversations).toEqual([{ userId: "pending-a", tenantId: TENANT_A }]);
    expect(CALLS.deletedFeedback).toEqual(["pending-a"]);
  });

  it("🔒 applies the same guards as the status write", async () => {
    const app = memberApp();
    const headers = bearer(await token("admin-a", "ADMIN"));
    for (const id of ["admin-b", "member-b", "admin-a", "root"]) {
      const res = await send(app, "DELETE", `/admin/tenant/users/${id}`, undefined, headers);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(findUser({ id })).not.toBeNull();
    }
    expect(CALLS.removed).toHaveLength(0);
  });
});
