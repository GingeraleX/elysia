/**
 * Bearer-token verification and role guards.
 *
 * What this module is: `extractToken` / `verifyToken` (used by every route that
 * needs to know who is calling) and the `require*` guards.
 *
 * What this module is NOT: the tenancy filter. Tenant isolation is enforced in
 * `weaviate/service.ts`, where every query carries its `tenant_id` predicate;
 * a route that reads Weaviate through that service cannot reach another
 * tenant's rows regardless of what this middleware did or did not inject.
 *
 * It used to derive a per-request `config` by calling into a service that
 * queried a Prisma model which does not exist — so that field always resolved
 * to the guest fallback. Both the field and the service are gone: identity is
 * the verified token, and per-tenant configuration is read from Weaviate where
 * it actually lives.
 */

import type { Elysia} from "elysia";
import { jwtVerify } from "jose";


/**
 * JWT payload structure
 */
export interface JWTPayload {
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
}

/**
 * Extract and validate JWT token
 */
export function extractToken(authHeader?: string): string | null {
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }
  return authHeader.slice(7);
}

/**
 * Verify JWT using HMAC-SHA256 (same secret as index.ts jwt plugin).
 * Returns decoded payload or null if invalid/expired.
 */
export async function verifyToken(token: string): Promise<JWTPayload | null> {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const { payload } = await jwtVerify(
      token,
      new TextEncoder().encode(secret)
    );
    return payload as unknown as JWTPayload;
  } catch {
    // Invalid signature, expired, malformed — treat as guest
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
    };

    if (token) {
      const payload = await verifyToken(token);

      if (payload) {
        context = {
          userId: payload.userId,
          tenantId: payload.tenantId,
          role: payload.role,
          isGuest: false,
        };
      }
      // An invalid or expired token keeps the GUEST default above. The guards
      // below then refuse anything that needs a real session.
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

