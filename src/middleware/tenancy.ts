/**
 * Multi-Tenancy Access Control Middleware
 * 
 * Enforces:
 * - Users can only access their own tenant's data
 * - OWNER can access any tenant
 * - Guests have extremely limited access
 * - All requests include tenant context
 */

import { Elysia, Context } from "elysia";
import { PrismaClient } from "@prisma/client";
import { injectTenantConfig } from "./config";

const prisma = new PrismaClient();

/**
 * JWT payload structure
 */
interface JWTPayload {
  userId: string;
  email: string;
  tenantId?: string;
  role: string;
}

/**
 * Enhanced context with multi-tenancy info
 */
export interface TenantContext {
  userId?: string;
  tenantId?: string;
  role: string;
  isGuest: boolean;
  config: any;
}

/**
 * Extract and validate JWT token
 */
function extractToken(authHeader?: string): string | null {
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }
  return authHeader.slice(7);
}

/**
 * Verify token and extract claims (simple verification - use jwt library in production)
 */
async function verifyToken(token: string): Promise<JWTPayload | null> {
  try {
    // In production, use @elysiajs/jwt to verify properly
    // For now, this is a placeholder
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64").toString());
    return payload;
  } catch {
    return null;
  }
}

/**
 * Main middleware: Inject tenant context into every request
 */
export function createTenancyMiddleware(app: Elysia) {
  return app.derive(async ({ headers }) => {
    const authHeader = headers.authorization;
    const token = extractToken(authHeader);

    let context: TenantContext = {
      role: "GUEST",
      isGuest: true,
      config: undefined,
    };

    if (token) {
      const payload = await verifyToken(token);

      if (payload) {
        context = {
          userId: payload.userId,
          tenantId: payload.tenantId,
          role: payload.role,
          isGuest: false,
          config: await injectTenantConfig(payload.userId, payload.tenantId),
        };
      } else {
        // Invalid token, treat as guest
        context.config = await injectTenantConfig();
      }
    } else {
      // No token, treat as guest with restrictive config
      context.config = await injectTenantConfig();
    }

    return { tenantContext: context };
  });
}

/**
 * Guard: Require authentication
 */
export function requireAuth(context: TenantContext) {
  if (context.isGuest) {
    throw new Error("Unauthorized: Authentication required");
  }
}

/**
 * Guard: Require specific tenant
 */
export function requireTenant(context: TenantContext, tenantId: string) {
  if (context.isGuest) {
    throw new Error("Unauthorized: Authentication required");
  }

  // OWNER can access any tenant
  if (context.role === "OWNER") {
    return;
  }

  // Others must be part of the requested tenant
  if (context.tenantId !== tenantId) {
    throw new Error("Unauthorized: Cannot access other tenant's data");
  }
}

/**
 * Guard: Require ADMIN or OWNER role in tenant
 */
export function requireAdmin(context: TenantContext) {
  if (context.isGuest) {
    throw new Error("Unauthorized: Authentication required");
  }

  if (context.role !== "ADMIN" && context.role !== "OWNER") {
    throw new Error("Unauthorized: Admin or Owner role required");
  }
}

/**
 * Guard: Require OWNER role
 */
export function requireOwner(context: TenantContext) {
  if (context.isGuest) {
    throw new Error("Unauthorized: Authentication required");
  }

  if (context.role !== "OWNER") {
    throw new Error("Unauthorized: Owner role required");
  }
}

/**
 * Middleware: Inject tenant context and auto-verify access
 * Usage: app.use(tenancyMiddleware)
 */
export function tenancyMiddleware(app: Elysia) {
  return createTenancyMiddleware(app);
}

export default {
  createTenancyMiddleware,
  requireAuth,
  requireTenant,
  requireAdmin,
  requireOwner,
  extractToken,
  verifyToken,
};

