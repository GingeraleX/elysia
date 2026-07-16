import { extractToken, verifyToken, type JWTPayload } from "../../presentation/middleware/tenancy";
import type { WeaviateService } from "../../infrastructure/weaviate/service";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import { enterTenantLogContext } from "../../shared/tenant-log-context";

/**
 * Who is calling a tenant-scoped route, and which tenant they may touch.
 *
 * Routes used to answer this themselves, and several answered it with the
 * `:user_id` in the path: `getUserTenants(params.user_id)` then a query against
 * that tenant. That is a cross-tenant read for anyone who knows a user id, and
 * it is invisible in a unit test of the route's happy path — which is why it
 * survived until the per-route isolation tests were written.
 *
 * The rules here are the ones the rest of the system already states:
 *
 *   1. A bearer token is verified, never parsed. An invalid or expired token is
 *      a 401 — it is not downgraded to a guest, because a caller who *tried* to
 *      authenticate must not silently receive anonymous powers.
 *   2. The role comes from PostgreSQL, not from the token. A `role: "OWNER"`
 *      claim inside a token signed with the right secret is still just a claim;
 *      the row behind the user id is the authority.
 *   3. An authenticated caller may name only themselves. Naming another user is
 *      a 403 (`tenant_mismatch`) unless the row says OWNER, which is the one
 *      role whose job is acting on another tenant's behalf.
 *   4. An unauthenticated caller is a guest: their tenant is the showcase
 *      tenant, **never** one derived from the user id they named. That is what
 *      makes "unauthenticated callers only reach the guest scope" true even
 *      when the path says otherwise.
 *   5. Writes by an authenticated caller require an approved account: a PENDING
 *      registration can sign in and read, but cannot create rows. Guests are not
 *      accounts at all — they may write, but only ever inside the guest scope,
 *      keyed by the fingerprint they name.
 *
 * The tenant of a resolved scope is `null` when it cannot be resolved. Routes
 * must treat that as "show nothing", never as "show everything".
 *
 * A denial is a reason, not a status: `presentation/http/denial.ts` owns the
 * number and the response body, so this module never decides what an HTTP
 * answer looks like.
 */

export type ScopeDenial = "unauthenticated" | "tenant_mismatch" | "forbidden";

export interface CallerScope {
  authenticated: boolean;
  guest: boolean;
  /** The user rows are scoped to: the caller, or the user an OWNER named. */
  userId: string;
  /** The tenant those rows live in, or null when it cannot be resolved. */
  tenantId: string | null;
  /** Role as PostgreSQL reports it (`OWNER`/`ADMIN`/`MEMBER`/`VIEWER`/`USER`). */
  role: string;
  /** `APPROVED`, `PENDING`, … as PostgreSQL reports it; `GUEST` when anonymous. */
  status: string;
  isOwner: boolean;
  /**
   * True when an OWNER named a different user, so the resolved tenant is not the
   * caller's own. Process-wide effects must be skipped on these calls: the local
   * inference slots belong to the running stack, and inspecting another tenant's
   * config must not retune that stack to the inspected tenant's models.
   */
  actingForOther: boolean;
}

export type ScopeResult = { ok: true; scope: CallerScope } | { ok: false; denial: ScopeDenial };

export interface ScopeUserRow {
  id: string;
  role: string;
  status: string;
  tenantId: string | null;
}

export interface ScopeDeps {
  verify: (token: string) => Promise<JWTPayload | null>;
  findUser: (id: string) => Promise<ScopeUserRow | null>;
  resolveTenantForUser: (id: string) => Promise<string | null>;
  showcaseTenantId: () => Promise<string | null>;
}

export interface ScopeInput {
  authorization?: string;
  /** The identity the request names in its path or body, if any. */
  claimedUserId?: string;
  /** Writes need an approved account; reads do not. */
  action?: "read" | "write";
}

/** Resolve who is calling, and why not when the answer is no. */
export async function resolveCallerScope(input: ScopeInput, deps: ScopeDeps): Promise<ScopeResult> {
  const claimed = (input.claimedUserId ?? "").trim();
  const token = extractToken(input.authorization);

  if (!token) {
    // Guest: showcase tenant, and the named fingerprint is only a row scope —
    // it can never select a tenant. A fingerprint that happens to be an account
    // id is not a fingerprint: an anonymous caller cannot act as an account, so
    // naming one is a cross-tenant attempt (the guest rows live under the
    // showcase tenant, the account's rows do not).
    if (claimed) {
      const namedAccount = await deps.findUser(claimed).catch(() => null);
      if (namedAccount) {
        return { ok: false, denial: "tenant_mismatch" };
      }
    }
    const tenantId = await deps.showcaseTenantId().catch(() => null);
    enterTenantLogContext(tenantId);
    return {
      ok: true,
      scope: {
        authenticated: false,
        guest: true,
        userId: claimed,
        tenantId,
        role: "GUEST",
        status: "GUEST",
        isOwner: false,
        actingForOther: false,
      },
    };
  }

  const payload = await deps.verify(token);
  if (!payload?.userId) {
    return { ok: false, denial: "unauthenticated" };
  }

  const user = await deps.findUser(payload.userId);
  if (!user) {
    // A token for an account that no longer exists authorizes nothing.
    return { ok: false, denial: "unauthenticated" };
  }

  const role = String(user.role ?? "").toUpperCase();
  const status = String(user.status ?? "").toUpperCase();
  const isOwner = role === "OWNER";

  if (claimed && claimed !== user.id && !isOwner) {
    return { ok: false, denial: "tenant_mismatch" };
  }

  if (input.action === "write" && status !== "APPROVED" && !isOwner) {
    return { ok: false, denial: "forbidden" };
  }

  const userId = claimed || user.id;
  // An OWNER naming someone else reads that user's tenant; everyone else reads
  // their own. Membership in Weaviate is authoritative, the column a fallback.
  const tenantId =
    userId === user.id
      ? ((await deps.resolveTenantForUser(user.id).catch(() => null)) ?? user.tenantId)
      : await deps.resolveTenantForUser(userId).catch(() => null);

  // Only an OWNER reaches here with userId !== user.id — a non-owner naming
  // another was denied above — so this is exactly "acting on another tenant".
  enterTenantLogContext(tenantId);
  return {
    ok: true,
    scope: {
      authenticated: true,
      guest: false,
      userId,
      tenantId,
      role,
      status,
      isOwner,
      actingForOther: userId !== user.id,
    },
  };
}

/**
 * Whether this caller may administer the tenant they resolved to.
 *
 * `role` here is the one PostgreSQL reported, not the token's claim — the same
 * rule the resolver above applies to everything else. OWNER is included because
 * running a tenant's branding is part of what that role exists for.
 */
export function isTenantAdmin(scope: CallerScope): boolean {
  return scope.authenticated && (scope.isOwner || scope.role === "ADMIN");
}

/** A resolved scope proven to be a tenant admin whose tenant resolved. */
export interface AdminScope extends CallerScope {
  tenantId: string;
}

export type AdminScopeResult = { ok: true; scope: AdminScope } | { ok: false; denial: ScopeDenial };

/**
 * The admin pages' gate: a tenant admin (ADMIN or OWNER) acting on a tenant that
 * actually resolved. Bundling the `isTenantAdmin` check and the non-null tenant
 * here means a route reads `scope.tenantId` as a `string`, not a cast — the
 * narrowing is the port's job, not each route's.
 */
export async function resolveAdminScope(
  input: ScopeInput,
  deps: ScopeDeps,
): Promise<AdminScopeResult> {
  const scoped = await resolveCallerScope(input, deps);
  if (!scoped.ok) return scoped;
  if (!isTenantAdmin(scoped.scope) || !scoped.scope.tenantId) {
    return { ok: false, denial: "forbidden" };
  }
  return { ok: true, scope: { ...scoped.scope, tenantId: scoped.scope.tenantId } };
}

export type OwnerScopeResult =
  { ok: true; scope: CallerScope } | { ok: false; denial: ScopeDenial };

/** The system overview's gate: the caller's row must say OWNER. */
export async function resolveOwnerScope(
  input: ScopeInput,
  deps: ScopeDeps,
): Promise<OwnerScopeResult> {
  const scoped = await resolveCallerScope(input, deps);
  if (!scoped.ok) return scoped;
  if (!scoped.scope.isOwner) return { ok: false, denial: "forbidden" };
  return scoped;
}

/**
 * The two lookups scoping needs from the data layer. Narrower than the service
 * on purpose: a route that resolves a caller does not thereby get to write
 * collections, and this is the type that says so.
 */
export type ScopeTenantPort = Pick<WeaviateService, "getUserTenants" | "getShowcaseTenantId">;

/** The production wiring of {@link ScopeDeps} for a route that has the service. */
export function scopeDepsFor(deps: ScopeTenantPort): ScopeDeps {
  return {
    verify: verifyToken,
    findUser: async (id) => {
      return accounts.findByIdentity(id);
    },
    resolveTenantForUser: async (id) => (await deps.getUserTenants(id))[0]?.tenant_id ?? null,
    showcaseTenantId: () => deps.getShowcaseTenantId(),
  };
}
