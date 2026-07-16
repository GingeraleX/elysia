/**
 * Whether a bearer token still names a usable session.
 *
 * The frontend keeps the token in `localStorage` and restores it on every load,
 * so the first question the server has to answer is not "what may this caller
 * read" but "is this caller still anyone at all". Without that answer a
 * revoked or expired token produces an authenticated-looking workspace whose
 * tenant-scoped reads are refused one by one — the caller sees the app and the
 * refusals at the same time, and has to guess which of the two is true.
 *
 * The rules are the ones the rest of the system already states:
 *
 *   1. The token is verified, never parsed. A bad signature or an expired `exp`
 *      is a refusal, not a guest session: a caller who *tried* to authenticate
 *      must not silently receive anonymous powers.
 *   2. The role and the approval status come from PostgreSQL, not from the
 *      token. A claim inside a token signed with the right secret is still just
 *      a claim; the row behind the user id is the authority. This is the same
 *      rule `tenancy/caller-scope.ts` applies, and it is why this module reads
 *      the account instead of trusting the payload.
 *   3. An account that is no longer `APPROVED` has no session. A signup that
 *      was approved once and rejected later must not keep working on the token
 *      it was given.
 *
 * The dependencies are ports, so the decision is a pure function of what the
 * caller proves and what the account says — no framework, no database, no
 * environment.
 */

/** The claims a token must carry to name an account. */
export interface SessionClaims {
  userId: string;
}

/** The account row behind a session. */
export interface SessionAccount {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  tenantId: string | null;
}

/** What the session resolver needs from the world. */
export interface SessionDeps {
  /** Verify a token; null when it is invalid, expired or malformed. */
  verify: (token: string) => Promise<SessionClaims | null>;
  /** The account the token names; null when it no longer exists. */
  findAccount: (id: string) => Promise<SessionAccount | null>;
}

/** Who the session belongs to, as the account row describes them. */
export interface SessionIdentity {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  tenantId: string | null;
}

export type SessionResult =
  { ok: true; session: SessionIdentity } | { ok: false; reason: "unauthenticated" };

/** The only refusal this resolver can give. */
export const UNAUTHENTICATED = "unauthenticated" as const;

/**
 * Resolve a token into the session it names.
 *
 * A refusal is not an error: it is the answer "this token buys nothing", and
 * the caller decides what HTTP that becomes.
 */
export async function resolveSession(
  token: string | null,
  deps: SessionDeps,
): Promise<SessionResult> {
  if (!token) return { ok: false, reason: UNAUTHENTICATED };

  const claims = await deps.verify(token);
  if (!claims?.userId) return { ok: false, reason: UNAUTHENTICATED };

  const account = await deps.findAccount(claims.userId);
  if (!account) return { ok: false, reason: UNAUTHENTICATED };
  if (String(account.status ?? "").toUpperCase() !== "APPROVED") {
    return { ok: false, reason: UNAUTHENTICATED };
  }

  return {
    ok: true,
    session: {
      id: account.id,
      email: account.email,
      name: account.name,
      role: account.role,
      status: account.status,
      tenantId: account.tenantId,
    },
  };
}
