import type { Prisma, TenantInvite } from "../../../../generated/prisma/client";
import prisma from "../prisma";

/**
 * The only module that touches the `tenant_invite` table.
 *
 * Consumption and revocation are conditional updates rather than read-then-
 * write: two registrations racing on one link, or a revoke racing a signup,
 * are decided by the `count` the update reports, not by which handler read
 * the row first.
 */
export type InviteRecord = TenantInvite;

export const invites = {
  create(data: Prisma.TenantInviteCreateInput): Promise<InviteRecord> {
    return prisma.tenantInvite.create({ data });
  },

  findByTokenHash(tokenHash: string): Promise<InviteRecord | null> {
    return prisma.tenantInvite.findUnique({ where: { tokenHash } });
  },

  /** Newest first, capped so one page cannot scan the table. */
  listByTenant(tenantId: string): Promise<InviteRecord[]> {
    return prisma.tenantInvite.findMany({
      where: { tenantId },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  },

  /**
   * Claim a link for one registration. Returns true only for the caller whose
   * update landed — an already used, revoked or expired link claims nothing.
   */
  async claim(id: string, userId: string, now: Date = new Date()): Promise<boolean> {
    const { count } = await prisma.tenantInvite.updateMany({
      where: { id, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now, usedBy: userId },
    });
    return count === 1;
  },

  /** Revoke an unused link of one tenant. Returns true when it was revoked. */
  async revoke(id: string, tenantId: string, now: Date = new Date()): Promise<boolean> {
    const { count } = await prisma.tenantInvite.updateMany({
      where: { id, tenantId, usedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    return count === 1;
  },
};
