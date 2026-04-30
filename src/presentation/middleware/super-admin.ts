/**
 * Super-admin allowlist
 *
 * The OWNER role is what unlocks user & role management (/admin/users*).
 * Only emails on this allowlist are ever granted OWNER — they are force-promoted
 * at every login, and the PATCH role endpoint refuses to hand OWNER to anyone
 * else or strip it from them.
 *
 * Configure via OWNER_EMAILS in backend/.env (comma-separated).
 * Default: the founder account.
 */
const OWNER_EMAILS = new Set(
  (process.env.OWNER_EMAILS ?? "a.pasqualetti@arcanode.io")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

export function isSuperAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return OWNER_EMAILS.has(email.toLowerCase());
}
