import prisma from "../services/prisma";

/**
 * Guest quota counters. The caller depends on this interface, not on Prisma, so
 * the rate limiter can be exercised with an in-memory store.
 */
export interface QuotaStore {
  bump(bucket: string, day: string): Promise<number>;
  deleteOtherDays(day: string): Promise<void>;
}

export function createQuotaStore(): QuotaStore {
  return {
    async bump(bucket, day) {
      const row = await prisma.guestQuota.upsert({
        where: { bucket_day: { bucket, day } },
        create: { bucket, day, count: 1 },
        update: { count: { increment: 1 } },
        select: { count: true },
      });
      return row?.count ?? 1;
    },
    async deleteOtherDays(day) {
      await prisma.guestQuota.deleteMany({ where: { day: { not: day } } });
    },
  };
}
