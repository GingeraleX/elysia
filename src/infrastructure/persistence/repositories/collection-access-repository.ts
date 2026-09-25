import prisma from "../prisma";

/**
 * The only module that touches the `CollectionAccess` table.
 *
 * A grant is one (tenant, collection, user) row. A collection with no rows is
 * open to every member of its tenant; the first row restricts it to exactly the
 * listed users. Replacing a collection's grants is therefore "delete them all,
 * then insert the new set" in one transaction, so a reader never sees a half
 * written allow-list. An empty set leaves the collection open again.
 */
export interface CollectionAccessRow {
  tenantId: string;
  collectionName: string;
  userId: string;
}

const ROW_SELECT = { tenantId: true, collectionName: true, userId: true } as const;

export const collectionAccess = {
  /** Every grant in a tenant, for the admin matrix and the read-time filter. */
  listByTenant(tenantId: string): Promise<CollectionAccessRow[]> {
    return prisma.collectionAccess.findMany({ where: { tenantId }, select: ROW_SELECT });
  },

  /** Replace one collection's allow-list. An empty list reopens it. */
  replaceForCollection(
    tenantId: string,
    collectionName: string,
    userIds: readonly string[],
  ): Promise<void> {
    return prisma.$transaction(async (tx) => {
      await tx.collectionAccess.deleteMany({ where: { tenantId, collectionName } });
      if (userIds.length > 0) {
        await tx.collectionAccess.createMany({
          data: userIds.map((userId) => ({ tenantId, collectionName, userId })),
        });
      }
    });
  },
};
