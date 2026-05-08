import "dotenv/config";
import { defineConfig, env } from "prisma/config";

/**
 * Prisma 7 CLI configuration.
 *
 * v7 removed the `url` field from the schema's datasource block, stopped
 * loading .env automatically, and requires the connection string for CLI
 * operations (migrate, db) to come from here. `dotenv/config` restores the
 * .env loading the CLI used to do implicitly; CI exports the variable instead,
 * so the same file works in both places.
 *
 * The application does not use this file: `src/infrastructure/persistence/prisma.ts`
 * builds the client with the pg driver adapter, which is the only runtime path to
 * the database.
 *
 * `db execute`, `migrate deploy` and `migrate status` no longer accept `--schema`
 * in v7 — this file is how they learn both the schema path and the URL, so the CLI
 * has to run with `backend/` as its working directory.
 */
export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: env("DATABASE_URL"),
  },
});
