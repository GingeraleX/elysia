/**
 * The session behind the "as a guest" button.
 *
 * The button used to mean "no credential at all": the frontend dropped the
 * token, the backend answered in the guest scope, and a visitor could browse
 * the showcase collections but never the ERP. `erp-access.ts` refuses a caller
 * that is not an approved account, and the credential allowlist is matched by
 * user id — a device fingerprint can never be in it. A guest therefore had no
 * configuration of its own to be missing; it had no identity to hold one.
 *
 * A deployment whose demo is the founder's workspace needs an account behind
 * the button. This module is that account's policy: which account may be
 * handed to a visitor, and when.
 *
 * The rules:
 *
 *   1. The account is named by the deployment, never by the visitor. The
 *      request carries no identity at all, so a caller cannot ask for another
 *      account's session.
 *   2. The account must be approved, and must resolve to the showcase tenant —
 *      the tenant whose collections and configuration the button is about. An
 *      account that resolves somewhere else is a misconfiguration, not a
 *      session.
 *   3. The account may not administer its tenant. The button is a public door:
 *      a token that carries OWNER or ADMIN would let whoever walks through it
 *      approve accounts and manage members of the showcase tenant.
 *   4. The token carries the account's own claims, so every gate downstream
 *      (caller scope, ERP access, the write-approval queue) sees exactly what
 *      it sees for a signed-in account. Nothing about the guest path is
 *      special-cased anywhere else.
 *
 * The dependencies are ports, so the decision is a pure function of what the
 * deployment says and what the account row says — no framework, no database,
 * no environment.
 */

/** The account row the policy reads. */
export interface GuestSessionAccount {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  tenantId: string | null;
}

/** The identity the session belongs to, as the account row describes it. */
export interface GuestSessionUser {
  id: string;
  email: string;
  name: string | null;
  role: string;
  tenantId: string;
}

/**
 * The claims the session token carries — the same ones a login carries.
 *
 * A type alias rather than an interface on purpose: the token signer takes a
 * record of unknown values, and only an alias carries the implicit index
 * signature that makes one assignable to it.
 */
export type GuestSessionClaims = {
  userId: string;
  email: string;
  tenantId: string;
  role: string;
  exp: number;
};

/** What the policy needs from the world. */
export interface GuestSessionDeps {
  /** The account the deployment backs the guest button with; null when it has none. */
  demoAccountId: () => string | null;
  findAccount: (id: string) => Promise<GuestSessionAccount | null>;
  resolveTenantForUser: (id: string) => Promise<string | null>;
  showcaseTenantId: () => Promise<string | null>;
  sign: (claims: GuestSessionClaims) => Promise<string>;
  /** How long the session is good for, in seconds. */
  ttlSeconds: () => number;
}

export type GuestSessionResult =
  | { ok: true; token: string; user: GuestSessionUser; expiresIn: number }
  | { ok: false; reason: "not_configured" | "unavailable" | "forbidden" };

/** The roles a public door may not hand out. */
const ADMIN_ROLES = new Set(["OWNER", "ADMIN"]);

/**
 * Issue the guest session, if the deployment has one to give.
 *
 * A refusal is not an error: it is the answer "there is no demo session here",
 * and the caller decides what HTTP that becomes. The frontend treats it as the
 * signal to fall back to the token-less guest scope.
 */
export async function issueGuestSession(
  deps: GuestSessionDeps,
): Promise<GuestSessionResult> {
  const accountId = deps.demoAccountId();
  if (!accountId) return { ok: false, reason: "not_configured" };

  const showcase = await deps.showcaseTenantId().catch(() => null);
  if (!showcase) return { ok: false, reason: "not_configured" };

  const account = await deps.findAccount(accountId).catch(() => null);
  if (!account) return { ok: false, reason: "unavailable" };
  if (String(account.status ?? "").toUpperCase() !== "APPROVED") {
    return { ok: false, reason: "forbidden" };
  }

  const role = String(account.role ?? "").toUpperCase();
  if (ADMIN_ROLES.has(role)) return { ok: false, reason: "forbidden" };

  // The session is about the showcase tenant. An account that resolves to
  // another one would hand the visitor a workspace that is not the demo.
  const tenantId = await deps.resolveTenantForUser(account.id).catch(() => null);
  if (tenantId !== showcase) return { ok: false, reason: "unavailable" };

  const expiresIn = deps.ttlSeconds();
  const token = await deps.sign({
    userId: account.id,
    email: account.email,
    tenantId,
    role,
    exp: Math.floor(Date.now() / 1000) + expiresIn,
  });

  return {
    ok: true,
    token,
    expiresIn,
    user: {
      id: account.id,
      email: account.email,
      name: account.name,
      role,
      tenantId,
    },
  };
}
