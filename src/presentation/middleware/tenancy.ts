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

import type { Elysia } from "elysia";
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
 * Read this deployment's claims out of a verified token.
 *
 * `jwtVerify` answers with jose's own payload type, where every field is
 * `unknown`: a signature proves who minted the token, not what it contains. This
 * used to be `payload as unknown as JWTPayload`, so any token signed with our
 * secret but carrying a different claim set — an older format, another service,
 * a hand-rolled test token — produced an authenticated context with `userId:
 * undefined` and `role: undefined`. The guards below read that as a real session.
 *
 * A token missing the claims the routes read is therefore treated exactly like a
 * bad signature: no session.
 */
export function asJwtPayload(claims: unknown): JWTPayload | null {
  // The claims arrive from two verifiers with two different payload types — the
  // one jose hands back and the one the Elysia JWT plugin hands back — and
  // neither of them is this function's business. What matters is that the four
  // claims the routes read are present and of the right type, so the parameter
  // is `unknown` and the shape is checked here.
  if (typeof claims !== "object" || claims === null) return null;
  const { userId, email, role, tenantId } = claims as Record<string, unknown>;
  if (typeof userId !== "string" || !userId) return null;
  if (typeof email !== "string" || !email) return null;
  if (typeof role !== "string" || !role) return null;
  // `routes/auth.ts` signs `tenantId: primaryTenantId`, which is null for an
  // account that has no tenant yet — so null and absent both mean "no tenant".
  if (tenantId !== undefined && tenantId !== null && typeof tenantId !== "string") {
    return null;
  }
  return {
    userId,
    email,
    role,
    ...(typeof tenantId === "string" && tenantId ? { tenantId } : {}),
  };
}

/**
 * Verify JWT using HMAC-SHA256 (same secret as index.ts jwt plugin).
 * Returns decoded payload or null if invalid/expired.
 */
export async function verifyToken(token: string): Promise<JWTPayload | null> {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret));
    return asJwtPayload(payload);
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
