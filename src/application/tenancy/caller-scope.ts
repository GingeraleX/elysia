import { extractToken, verifyToken, type JWTPayload } from "../../presentation/middleware/tenancy";
import { STATUS_BY_CODE } from "../../presentation/http/errors";
import type { WeaviateService } from "../../infrastructure/weaviate/service";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";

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
}

export type ScopeResult =
  { ok: true; scope: CallerScope } | { ok: false; status: 401 | 403; denial: ScopeDenial };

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

/** HTTP status for a denial, so every route answers the same way. */
export function denialStatus(denial: ScopeDenial): 401 | 403 {
  // Same table the HTTP layer uses: a denial is not a local decision.
  return denial === "unauthenticated" ? STATUS_BY_CODE.unauthorized : STATUS_BY_CODE.forbidden;
}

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
        return { ok: false, status: 403, denial: "tenant_mismatch" };
      }
    }
    const tenantId = await deps.showcaseTenantId().catch(() => null);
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
      },
    };
  }

  const payload = await deps.verify(token);
  if (!payload?.userId) {
    return { ok: false, status: 401, denial: "unauthenticated" };
  }

  const user = await deps.findUser(payload.userId);
  if (!user) {
    // A token for an account that no longer exists authorizes nothing.
    return { ok: false, status: 401, denial: "unauthenticated" };
  }

  const role = String(user.role ?? "").toUpperCase();
  const status = String(user.status ?? "").toUpperCase();
  const isOwner = role === "OWNER";

  if (claimed && claimed !== user.id && !isOwner) {
    return { ok: false, status: 403, denial: "tenant_mismatch" };
  }

  if (input.action === "write" && status !== "APPROVED" && !isOwner) {
    return { ok: false, status: 403, denial: "forbidden" };
  }

  const userId = claimed || user.id;
  // An OWNER naming someone else reads that user's tenant; everyone else reads
  // their own. Membership in Weaviate is authoritative, the column a fallback.
  const tenantId =
    userId === user.id
      ? ((await deps.resolveTenantForUser(user.id).catch(() => null)) ?? user.tenantId)
      : await deps.resolveTenantForUser(userId).catch(() => null);

  return {
    ok: true,
    scope: { authenticated: true, guest: false, userId, tenantId, role, status, isOwner },
  };
}

/**
 * The two lookups scoping needs from the data layer. Narrower than the service
 * on purpose: a route that resolves a caller does not thereby get to write
 * collections, and this is the type that says so.
 */
export type ScopeTenantPort = Pick<WeaviateService, "resolveTenantForUser" | "getShowcaseTenantId">;

/** The production wiring of {@link ScopeDeps} for a route that has the service. */
export function scopeDepsFor(deps: ScopeTenantPort): ScopeDeps {
  return {
    verify: verifyToken,
    findUser: async (id) => {
      return accounts.findByIdentity(id);
    },
    resolveTenantForUser: (id) => deps.resolveTenantForUser(id),
    showcaseTenantId: () => deps.getShowcaseTenantId(),
  };
}

/** The shape every denied route returns, so the client can branch on `error`. */
export function denialResponse(denial: ScopeDenial, message = "Not allowed"): Response {
  return Response.json(
    { error: denial, message },
    { status: denialStatus(denial), headers: { "Cache-Control": "no-store" } },
  );
}
