/**
 * PrismaClient Singleton
 *
 * THIS IS THE ONLY FILE that instantiates PrismaClient.
 * All other files must: import prisma from "./prisma" (or relative path to here)
 *
 * Anti-pattern to avoid:
 *   ❌ `new PrismaClient()` anywhere else, including from the generated client
 *      at `backend/generated/prisma/client` (gitignored, rebuilt on install)
 *
 * Correct usage:
 *   ✅ import prisma from "./prisma"
 *
 * Prisma 7 has no Rust query engine: the client speaks to PostgreSQL through
 * the `pg` driver adapter, so the connection string is read here (and only
 * here) from DATABASE_URL, the same variable `prisma.config.ts` hands the CLI.
 */

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../generated/prisma/client";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  // Fail at startup, not on the first query: a missing DATABASE_URL used to
  // surface as an opaque driver error inside a request.
  throw new Error("DATABASE_URL is required (Prisma 7 connects through the pg driver adapter).");
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }),
  log: process.env.NODE_ENV === "development" ? ["query", "info", "warn", "error"] : ["error"],
});

export default prisma;
