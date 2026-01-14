-- Sign-in approval gate — the columns `prisma/schema.prisma` declares on `User`
-- but no migration ever added.
--
-- Every approval-aware surface (admin user management, raw audit, graph
-- presets) reads `status`, so against a database without this column each of
-- them fails with "The column `User.status` does not exist" instead of the
-- intended 401/403.
--
-- Idempotent by construction: the whole block runs only when `status` is
-- missing. The backfill therefore happens exactly once, on the database that
-- predates the gate. Re-running this file later must never approve accounts
-- that are still waiting — new registrations default to PENDING.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'User' AND column_name = 'status'
  ) THEN
    ALTER TABLE "User" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'PENDING';
    ALTER TABLE "User" ADD COLUMN "approvedAt" TIMESTAMP(3);
    ALTER TABLE "User" ADD COLUMN "approvedBy" TEXT;
    CREATE INDEX "User_status_idx" ON "User"("status");

    -- Accounts that already existed could already sign in, so they are
    -- approved; only registrations created after this migration wait.
    UPDATE "User" SET "status" = 'APPROVED';
  END IF;
END $$;
