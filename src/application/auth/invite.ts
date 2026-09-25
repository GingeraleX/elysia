import { randomBytes } from "node:crypto";

/**
 * Invite links: the token a tenant admin hands out, and the lifecycle of the
 * row behind it.
 *
 * The plaintext token exists only in the creation response — the database
 * stores its SHA-256 hash, so a leaked table dump cannot be turned into
 * working invite links. Registration looks a token up by that hash and
 * consumes it with a conditional update, which is what makes a link
 * single-use even when two people open it at the same moment.
 */

/** An open link stays usable for a week, then dies on its own. */
export const INVITE_TTL_DAYS = 7;

export interface InviteToken {
  /** The URL-safe secret, shown once at creation. */
  token: string;
  /** What the database stores and looks up. */
  tokenHash: string;
}

export function generateInviteToken(): InviteToken {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashInviteToken(token) };
}

export function hashInviteToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export function inviteExpiresAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
}

/** The fields of an invite row the lifecycle is decided from. */
export interface InviteLifecycle {
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

export type InviteState = "active" | "used" | "revoked" | "expired";

/**
 * The state a link is in right now. Revocation and use are checked before
 * expiry so a consumed link never reads as merely expired — the admin list
 * says what actually happened to it.
 */
export function inviteState(invite: InviteLifecycle, now: Date = new Date()): InviteState {
  if (invite.revokedAt) return "revoked";
  if (invite.usedAt) return "used";
  if (invite.expiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}
