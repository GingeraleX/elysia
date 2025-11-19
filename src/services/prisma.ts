/**
 * PrismaClient Singleton
 *
 * THIS IS THE ONLY FILE that instantiates PrismaClient.
 * All other files must: import prisma from "./prisma" (or relative path to here)
 *
 * Anti-pattern to avoid:
 *   ❌ import { PrismaClient } from "@prisma/client"; const prisma = new PrismaClient()
 *
 * Correct usage:
 *   ✅ import prisma from "../services/prisma"
 */

import { PrismaClient } from "@prisma/client"

const prisma = new PrismaClient({
  log: process.env.NODE_ENV === "development"
    ? ["query", "info", "warn", "error"]
    : ["error"],
})

export default prisma

