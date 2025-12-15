-- Sign-in approval gate + guest message quota.
--
-- Existing accounts are backfilled to APPROVED so the deploy never locks out a
-- live user: the DEFAULT 'PENDING' only applies to rows created AFTER this
-- migration (registrations insert the value explicitly).

-- AlterTable
ALTER TABLE "User" ADD COLUMN "status"     TEXT NOT NULL DEFAULT 'PENDING',
                   ADD COLUMN "approvedAt" TIMESTAMP(3),
                   ADD COLUMN "approvedBy" TEXT;

-- Backfill: everyone who could already log in keeps that right.
UPDATE "User"
   SET "status" = 'APPROVED',
       "approvedAt" = NOW()
 WHERE "status" = 'PENDING';

-- CreateIndex
CREATE INDEX "User_status_idx" ON "User"("status");

-- CreateTable
CREATE TABLE "GuestQuota" (
    "id" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuestQuota_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GuestQuota_bucket_day_key" ON "GuestQuota"("bucket", "day");

-- CreateIndex
CREATE INDEX "GuestQuota_day_idx" ON "GuestQuota"("day");
