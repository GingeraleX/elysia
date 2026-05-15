/**
 * theme-auth.test.ts — who may read and write a tenant's theme, through HTTP.
 *
 * The theme group was the one that never adopted `callerScope`. It decoded the
 * bearer token itself, with `Buffer.from(payload, "base64")`, and trusted
 * `tenantId` and `role` straight out of the payload — no signature was ever
 * checked. Anyone could mint `{ tenantId: <someone else>, role: "ADMIN" }` and
 * read or rewrite another tenant's branding, including the domain that decides
 * which theme every visitor sees.
 *
 * These cases drive the real route factory on a plain Elysia app: no server, no
 * PostgreSQL, no Weaviate. `prisma` is replaced by a module mock and the data
 * layer by a stateful collection double, so what is under test is the decision.
 *
 * Three things must hold at once:
 *   - a forged or self-elevated credential writes nothing;
 *   - an ADMIN of one tenant cannot reach another tenant's theme by its id;
 *   - the public path (domain → white label) still answers with no credential,
 *     because a visitor of any role has to land on the operator's theme.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, mock } from "bun:test";
import { SignJWT } from "jose";
import { createBase, type DecoratedApp } from "../../src/app/base";
import { weaviateDouble } from "./support/weaviate-double";
import { defined } from "../support/narrow";

const SECRET = "theme-auth-secret-at-least-32-chars";
/** What a forger would sign with: a valid-looking JWT, the wrong key. */
const FORGED_SECRET = "attacker-key-that-this-deployment-never-issued";

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const SHOWCASE = "tenant-showcase";

const USERS = [
  { id: "admin-a", role: "ADMIN", status: "APPROVED", tenantId: TENANT_A },
  { id: "member-a", role: "MEMBER", status: "APPROVED", tenantId: TENANT_A },
  { id: "admin-b", role: "ADMIN", status: "APPROVED", tenantId: TENANT_B },
  { id: "owner", role: "OWNER", status: "APPROVED", tenantId: null },
  { id: "pending-a", role: "ADMIN", status: "PENDING", tenantId: TENANT_A },
];

const findUser = (id: string) => USERS.find((u) => u.id === id) ?? null;

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => findUser(where.id),
      findMany: async () => USERS,
    },
  },
}));

// ── stateful collection double ──────────────────────────────────────────────
interface StoredObject {
  uuid: string;
  properties: Record<string, unknown>;
}

let store: StoredObject[] = [];

interface FilterLike {
  target?: { property?: string };
  value?: unknown;
  filters?: unknown[];
}

/** Evaluate the equality predicates the service builds, including `Filters.and`. */
function matchesRow(properties: Record<string, unknown>, filter: unknown): boolean {
  if (!filter) return true;
  const f = filter as FilterLike;
  const property = f.target?.property;
  if (property) return properties[property] === f.value;
  if (Array.isArray(f.filters)) return f.filters.every((sub) => matchesRow(properties, sub));
  return true;
}

const collection = {
  filter: {
    byProperty: (name: string) => ({
      equal: (value: unknown) => ({ operator: "Equal", target: { property: name }, value }),
    }),
  },
  query: {
    fetchObjects: async (opts?: { filters?: unknown; limit?: number }) => {
      const objects = store.filter((row) => matchesRow(row.properties, opts?.filters));
      return { objects: opts?.limit ? objects.slice(0, opts.limit) : objects };
    },
    fetchObjectById: async (id: string) => {
      const row = store.find((candidate) => candidate.uuid === id);
      return row ? { uuid: row.uuid, properties: row.properties } : null;
    },
  },
  data: {
    insert: async ({ id, properties }: { id: string; properties: Record<string, unknown> }) => {
      store.push({ uuid: id, properties });
      return id;
    },
    update: async ({ id, properties }: { id: string; properties: Record<string, unknown> }) => {
      const row = store.find((candidate) => candidate.uuid === id);
      if (row) Object.assign(row.properties, properties);
    },
    deleteById: async (id: string) => {
      store = store.filter((candidate) => candidate.uuid !== id);
      return true;
    },
  },
};

const dataLayer = () =>
  weaviateDouble({
    v3Client: async () => ({ collections: { get: () => collection } }),
    resolveTenantForUser: async (userId: string) => findUser(userId)?.tenantId ?? SHOWCASE,
    getShowcaseTenantId: async () => SHOWCASE,
  });

// ── fixtures ────────────────────────────────────────────────────────────────
const themeJson = (whiteLabel: Record<string, unknown>) => JSON.stringify({ whiteLabel });

function seedTheme(
  uuid: string,
  tenantId: string,
  name: string,
  options: { isDefault?: boolean; whiteLabel?: Record<string, unknown> } = {},
) {
  const now = "2026-01-01T00:00:00.000Z";
  const whiteLabel = options.whiteLabel ?? {};
  const primaryDomain =
    typeof whiteLabel.primaryDomain === "string" ? whiteLabel.primaryDomain : "";
  store.push({
    uuid,
    properties: {
      uuid,
      tenant_id: tenantId,
      name,
      is_default: options.isDefault ?? false,
      theme_json: themeJson(whiteLabel),
      primary_domain: primaryDomain,
      created_at: now,
      updated_at: now,
    },
  });
}

const BETA = { brandName: "Beta", primaryDomain: "beta.example" };

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  store = [];
  seedTheme("theme-b", TENANT_B, "Beta brand", { isDefault: true, whiteLabel: BETA });
});

// ── app assembly, after the mock is in place ────────────────────────────────
// Loaded after the prisma mock is registered, so the module graph the route
// pulls in (caller scope → account repository → prisma) sees the double.
let createThemeRoutes: (app: DecoratedApp, service: ReturnType<typeof dataLayer>) => unknown;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  ({ createThemeRoutes } = await import("../../src/presentation/routes/theme"));
});

const originalSecret = process.env.JWT_SECRET;
afterAll(() => {
  process.env.JWT_SECRET = originalSecret;
  mock.restore();
});

function appWith(service = dataLayer()): DecoratedApp {
  const app = createBase(SECRET);
  createThemeRoutes(app, service);
  return app;
}

async function token(
  userId: string,
  claims: Record<string, unknown> = {},
  secret = SECRET,
): Promise<string> {
  return new SignJWT({ userId, email: `${userId}@example.test`, role: "MEMBER", ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

const request = (
  app: DecoratedApp,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
) =>
  app.handle(
    new Request(`http://test.local${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
  );

const themePayload = (name: string, whiteLabel: Record<string, unknown> = {}) => ({
  name,
  is_default: false,
  theme: { whiteLabel },
});

const themesOf = (tenantId: string) => store.filter((row) => row.properties.tenant_id === tenantId);

const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

// ── the bypass ──────────────────────────────────────────────────────────────
//
// Every case here signs with a key this deployment never issued, and asserts the
// payload's own claims. Before the fix the routes answered 2xx and wrote, because
// they base64-decoded the payload and believed it.
describe("a token signed with the wrong key is not a credential", () => {
  const forged = async () =>
    token("member-a", { tenantId: TENANT_B, role: "ADMIN" }, FORGED_SECRET);

  it("🔒 CRITICAL: cannot create a theme in the tenant it names", async () => {
    const app = appWith();
    const res = await request(app, "POST", "/settings/theme", {
      body: themePayload("Hijacked"),
      headers: bearer(await forged()),
    });
    expect(res.status).toBe(401);
    expect(themesOf(TENANT_B)).toHaveLength(1);
    expect(themesOf(TENANT_B).some((row) => row.properties.name === "Hijacked")).toBe(false);
  });

  it("🔒 CRITICAL: cannot list another tenant's themes", async () => {
    const app = appWith();
    const res = await request(app, "GET", "/settings/theme", {
      headers: bearer(await forged()),
    });
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toBe("unauthenticated");
  });

  it("🔒 CRITICAL: cannot delete a theme it names the tenant of", async () => {
    const app = appWith();
    const res = await request(app, "DELETE", "/settings/theme/theme-b", {
      headers: bearer(await forged()),
    });
    expect(res.status).toBe(401);
    // The branding every visitor of beta.example sees is still there.
    expect(themesOf(TENANT_B)).toHaveLength(1);
  });

  it("🔒 CRITICAL: cannot rewrite another tenant's white label", async () => {
    const app = appWith();
    const res = await request(app, "PUT", "/settings/theme/whitelabel", {
      body: { brandName: "Phish" },
      headers: bearer(await forged()),
    });
    expect(res.status).toBe(401);
    const beta = defined(themesOf(TENANT_B)[0]);
    expect(beta.properties.theme_json).toBe(themeJson(BETA));
  });
});

// ── the claim is not the role ───────────────────────────────────────────────
describe("PostgreSQL decides the role, never the claim", () => {
  it("🔒 CRITICAL: a MEMBER whose token claims ADMIN cannot create a theme", async () => {
    const app = appWith();
    const res = await request(app, "POST", "/settings/theme", {
      body: themePayload("Self promoted"),
      // Correctly signed, so the claim is readable — and still not the authority.
      headers: bearer(await token("member-a", { role: "ADMIN", tenantId: TENANT_B })),
    });
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("forbidden");
    expect(themesOf(TENANT_B)).toHaveLength(1);
  });

  it("🔒 CRITICAL: an unapproved ADMIN cannot write", async () => {
    const app = appWith();
    const res = await request(app, "POST", "/settings/theme", {
      body: themePayload("Pending write"),
      headers: bearer(await token("pending-a", { role: "ADMIN" })),
    });
    expect(res.status).toBe(403);
    expect(themesOf(TENANT_A)).toHaveLength(0);
  });

  it("ignores a claimed tenant and writes to the caller's own", async () => {
    const app = appWith();
    const res = await request(app, "POST", "/settings/theme", {
      body: themePayload("Admin A brand"),
      headers: bearer(await token("admin-a", { role: "ADMIN", tenantId: TENANT_B })),
    });
    expect(res.status).toBe(201);
    expect(themesOf(TENANT_A)).toHaveLength(1);
    // The claim named B; the row and the membership say A.
    expect(themesOf(TENANT_B)).toHaveLength(1);
  });
});

// ── a theme id is not an authorization ──────────────────────────────────────
//
// Even with a valid ADMIN credential, the id in the path addresses a row that
// belongs to some tenant. It has to be the caller's, or the answer is "not
// found" — the same rule the collection routes apply to a foreign name.
describe("another tenant's theme id is not found", () => {
  it("🔒 CRITICAL: cannot update it", async () => {
    const app = appWith();
    const res = await request(app, "PUT", "/settings/theme/theme-b", {
      body: { name: "Hijacked" },
      headers: bearer(await token("admin-a", { role: "ADMIN" })),
    });
    expect(res.status).toBe(404);
    expect(defined(themesOf(TENANT_B)[0]).properties.name).toBe("Beta brand");
  });

  it("🔒 CRITICAL: cannot delete it", async () => {
    const app = appWith();
    const res = await request(app, "DELETE", "/settings/theme/theme-b", {
      headers: bearer(await token("admin-a", { role: "ADMIN" })),
    });
    expect(res.status).toBe(404);
    expect(themesOf(TENANT_B)).toHaveLength(1);
  });

  it("🔒 CRITICAL: cannot make it the default", async () => {
    const app = appWith();
    const res = await request(app, "PUT", "/settings/theme/theme-b/default", {
      headers: bearer(await token("admin-a", { role: "ADMIN" })),
    });
    expect(res.status).toBe(404);
    expect(defined(themesOf(TENANT_B)[0]).properties.is_default).toBe(true);
  });
});

// ── the admin's own tenant still works ──────────────────────────────────────
describe("an ADMIN owns their tenant's theme", () => {
  const admin = async () => token("admin-a", { role: "ADMIN" });

  it("creates one, and records who wrote it", async () => {
    const app = appWith();
    const res = await request(app, "POST", "/settings/theme", {
      body: themePayload("Acme brand", { primaryDomain: "acme.example" }),
      headers: bearer(await admin()),
    });
    expect(res.status).toBe(201);
    const created = defined(themesOf(TENANT_A)[0]);
    expect(created.properties.tenant_id).toBe(TENANT_A);
    expect(created.properties.name).toBe("Acme brand");
    // The author is the resolved caller, not the empty string the route used to pass.
    expect(created.properties.author_id).toBe("admin-a");
    // The domain the operator picked is denormalised for the public lookup.
    expect(created.properties.primary_domain).toBe("acme.example");
  });

  it("writes the white label, and the domain visitors are matched on", async () => {
    // `PUT /settings/theme/whitelabel` shares a prefix with `PUT /settings/theme/:id`.
    // If the parameterised route shadowed this one, an operator could never reach
    // it — and the domain is what makes the public lookup answer at all.
    seedTheme("theme-a", TENANT_A, "Active", { isDefault: true });
    const app = appWith();

    const res = await request(app, "PUT", "/settings/theme/whitelabel", {
      body: { brandName: "Acme", primaryDomain: "acme.example" },
      headers: bearer(await token("admin-a", { role: "ADMIN" })),
    });
    expect(res.status).toBe(200);

    const row = defined(themesOf(TENANT_A)[0]);
    const stored = JSON.parse(String(row.properties.theme_json)) as {
      whiteLabel: { brandName?: string; primaryDomain?: string };
    };
    expect(stored.whiteLabel.brandName).toBe("Acme");
    // Denormalised so the public lookup does not deserialise every row.
    expect(row.properties.primary_domain).toBe("acme.example");
  });

  it("lists and updates its own", async () => {
    seedTheme("theme-a", TENANT_A, "Old name", { isDefault: true });
    const app = appWith();

    const listed = await request(app, "GET", "/settings/theme", {
      headers: bearer(await admin()),
    });
    expect(listed.status).toBe(200);

    const updated = await request(app, "PUT", "/settings/theme/theme-a", {
      body: { name: "New name" },
      headers: bearer(await admin()),
    });
    expect(updated.status).toBe(200);
    expect(defined(themesOf(TENANT_A)[0]).properties.name).toBe("New name");
  });

  it("deletes its own", async () => {
    seedTheme("theme-a", TENANT_A, "Disposable");
    const app = appWith();
    const res = await request(app, "DELETE", "/settings/theme/theme-a", {
      headers: bearer(await admin()),
    });
    expect(res.status).toBe(200);
    expect(themesOf(TENANT_A)).toHaveLength(0);
  });

  it("makes its own the default", async () => {
    seedTheme("theme-a", TENANT_A, "Candidate");
    const app = appWith();
    const res = await request(app, "PUT", "/settings/theme/theme-a/default", {
      headers: bearer(await admin()),
    });
    expect(res.status).toBe(200);
    expect(defined(themesOf(TENANT_A)[0]).properties.is_default).toBe(true);
  });

  it("serves its active theme to a signed-in member", async () => {
    seedTheme("theme-a", TENANT_A, "Active", { isDefault: true, whiteLabel: { brandName: "A" } });
    const app = appWith();
    const res = await request(app, "GET", "/settings/theme/active", {
      headers: bearer(await token("member-a")),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { theme: { name?: string } | null };
    expect(body.theme?.name).toBe("Active");
  });
});

// ── the public path is what makes theming work for every role ───────────────
describe("the public theming path answers without a credential", () => {
  it("resolves a domain to its white label", async () => {
    const app = appWith();
    const res = await request(app, "GET", "/public/branding?domain=beta.example");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { found: boolean; brandName?: string };
    expect(body.found).toBe(true);
    expect(body.brandName).toBe("Beta");
  });

  it("answers a guest with no theme rather than an error", async () => {
    const app = appWith();
    const res = await request(app, "GET", "/settings/theme/active");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { theme: unknown; public?: boolean };
    expect(body.theme).toBeNull();
    expect(body.public).toBe(true);
  });

  it("shows an admin's freshly saved domain to an anonymous visitor", async () => {
    // The whole point of the feature: the operator picks the domain, and the
    // visitor — whatever their role, signed in or not — lands on that theme.
    const app = appWith();
    const saved = await request(app, "POST", "/settings/theme", {
      body: themePayload("Acme brand", {
        brandName: "Acme",
        primaryDomain: "shop.acme.example",
      }),
      headers: bearer(await token("admin-a", { role: "ADMIN" })),
    });
    expect(saved.status).toBe(201);

    const visited = await request(app, "GET", "/public/branding?domain=shop.acme.example");
    expect(visited.status).toBe(200);
    const body = (await visited.json()) as { found: boolean; brandName?: string };
    expect(body.found).toBe(true);
    expect(body.brandName).toBe("Acme");
  });
});
