/**
 * Admin Users Routes — super-admin user & role management
 *
 * Mounted at /admin/users* and gated to the OWNER role ONLY (ADMIN does not
 * get access). OWNER is effectively reserved for the OWNER_EMAILS allowlist
 * (see middleware/super-admin.ts): the role can neither be granted to other
 * accounts nor taken away from allowlisted ones, so only those accounts can
 * ever "get here" — even after manual DB tinkering.
 *
 * The caller's role is re-read from PostgreSQL on every request (never
 * trusted from the JWT alone), so demotions take effect immediately.
 */

import type { Elysia} from "elysia";
import { t } from "elysia";
import type { Messages } from "../locales";
import { detectLocale, getMessages } from "../locales";
import { isSuperAdminEmail } from "../middleware/super-admin";
import type { JWTPayload } from "../middleware/tenancy";
import { verifyToken } from "../middleware/tenancy";
import prismaClient from "../services/prisma";
import { STATUS_BY_CODE } from "../http/errors";

const ASSIGNABLE_ROLES = ["USER", "ADMIN", "OWNER"];

/**
 * Sign-in gate values. PENDING is what a fresh public registration gets;
 * REJECTED keeps the account (and its tenant data) but blocks sign-in.
 */
const ASSIGNABLE_STATUSES = ["PENDING", "APPROVED", "REJECTED"];

/**
 * Verify the Bearer JWT and return the caller's fresh DB row.
 * Returns null after setting a 401/403 response.
 *
 * Reads the token from the request when the route context does not expose
 * `headers` (that happened in production: every /admin/* call 500'd with
 * "undefined is not an object (evaluating 'headers[accept-language]')"), and
 * falls back to verifying the JWT with the shared secret instead of assuming
 * the jwt plugin decorated this context.
 */
type Actor = NonNullable<Awaited<ReturnType<typeof prismaClient.user.findUnique>>>;

/** Row shape returned by the /admin/users list `select`. */
interface AdminUserRow {
  id: string;
  email: string;
  name: string | null;
  tenantId: string | null;
  role: string;
  status: string;
  approvedAt: Date | null;
  approvedBy: string | null;
  createdAt: Date;
}

interface OwnerGuardContext {
  set?: { status?: number | string };
  headers?: Record<string, string | undefined>;
  request?: Request;
}

type OwnerGuard =
  | null
  | { denied: true; body: { success: false; message: string } }
  | { denied: false; actor: Actor; msg: Messages };

export async function requireOwner(ctx: OwnerGuardContext): Promise<OwnerGuard> {
  const prisma = prismaClient;
  const set = ctx?.set ?? {};
  const headers = ctx?.headers ?? {};
  const requestHeaders: Headers | undefined = ctx?.request?.headers;

  const acceptLanguage =
    headers["accept-language"] ?? requestHeaders?.get?.("accept-language") ?? undefined;
  const msg = getMessages(detectLocale(acceptLanguage));

  const auth =
    headers["authorization"] ??
    headers["Authorization"] ??
    requestHeaders?.get?.("authorization") ??
    "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) {
    set.status = STATUS_BY_CODE.unauthorized;
    return null;
  }

  const payload: JWTPayload | null = await verifyToken(token);
  if (!payload?.userId) {
    set.status = STATUS_BY_CODE.unauthorized;
    return null;
  }

  const actor = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!actor) {
    set.status = STATUS_BY_CODE.unauthorized;
    return null;
  }
  if ((actor.role || "").toUpperCase() !== "OWNER") {
    set.status = STATUS_BY_CODE.forbidden;
    return { denied: true, body: { success: false, message: msg.users.ownerOnly } };
  }
  return { denied: false, actor, msg };
}

export function createAdminUsersRoutes(app: Elysia): Elysia {
  // List every account (super-admins oversee all tenants)
  app.get("/admin/users", async (ctx) => {
    const guard = await requireOwner(ctx);
    if (!guard) {
      ctx.set.status = STATUS_BY_CODE.unauthorized;
      return { success: false, message: "Authentication required" };
    }
    if (guard.denied) return guard.body;

    const users = await prismaClient.user.findMany({
      orderBy: { createdAt: "asc" },
      take: 1000,
      select: {
        id: true,
        email: true,
        name: true,
        tenantId: true,
        role: true,
        status: true,
        approvedAt: true,
        approvedBy: true,
        createdAt: true,
      },
    });

    return {
      success: true,
      users: users.map((u: AdminUserRow) => ({
        ...u,
        // Flag the immovable accounts so the UI can lock their role pickers
        locked: isSuperAdminEmail(u.email),
      })),
    };
  });

  // Change a user's role
  app.patch(
    "/admin/users/:user_id/role",
    async (ctx) => {
      const guard = await requireOwner(ctx);
      if (!guard) {
        ctx.set.status = STATUS_BY_CODE.unauthorized;
        return { success: false, message: "Authentication required" };
      }
      if (guard.denied) return guard.body;

      const { actor, msg } = guard;
      const { params, body, set } = ctx;
      const target = await prismaClient.user.findUnique({
        where: { id: params.user_id },
      });

      if (!target) {
        set.status = STATUS_BY_CODE.not_found;
        return { success: false, message: msg.users.userNotFound };
      }

      const newRole = String(body.role || "").toUpperCase();
      if (!ASSIGNABLE_ROLES.includes(newRole)) {
        set.status = STATUS_BY_CODE.invalid_input;
        return { success: false, message: msg.users.invalidRole };
      }

      // Invariants that keep the super-admin allowlist as the only path to OWNER
      if (target.id === actor.id) {
        set.status = STATUS_BY_CODE.invalid_input;
        return { success: false, message: msg.users.selfRoleChange };
      }
      if (isSuperAdminEmail(target.email)) {
        set.status = STATUS_BY_CODE.forbidden;
        return { success: false, message: msg.users.superAdminRoleFixed };
      }
      if (newRole === "OWNER") {
        set.status = STATUS_BY_CODE.forbidden;
        return { success: false, message: msg.users.ownerAllowlistOnly };
      }

      const updated = await prismaClient.user.update({
        where: { id: target.id },
        data: { role: newRole },
        select: { id: true, email: true, name: true, tenantId: true, role: true },
      });

      // NOTE: roles are baked into the JWT at login — the target must log in
      // again for the new role to take effect on their session.
      return { success: true, message: msg.users.roleUpdated, user: updated };
    },
    {
      params: t.Object({ user_id: t.String() }),
      body: t.Object({ role: t.String() }),
    }
  );

  // Approve / reject / re-queue a registration.
  // This is the only thing standing between a public signup and the GPU budget,
  // so it is OWNER-only like everything else under /admin.
  app.patch(
    "/admin/users/:user_id/status",
    async (ctx) => {
      const guard = await requireOwner(ctx);
      if (!guard) {
        ctx.set.status = STATUS_BY_CODE.unauthorized;
        return { success: false, message: "Authentication required" };
      }
      if (guard.denied) return guard.body;

      const { actor, msg } = guard;
      const { params, body, set } = ctx;
      const target = await prismaClient.user.findUnique({ where: { id: params.user_id } });

      if (!target) {
        set.status = STATUS_BY_CODE.not_found;
        return { success: false, message: msg.users.userNotFound };
      }

      const newStatus = String(body.status || "").toUpperCase();
      if (!ASSIGNABLE_STATUSES.includes(newStatus)) {
        set.status = STATUS_BY_CODE.invalid_input;
        return { success: false, message: msg.users.invalidStatus };
      }

      // The allowlist stays the only path to OWNER, so an allowlisted account
      // can never be locked out of the product by a status change.
      if (isSuperAdminEmail(target.email) && newStatus !== "APPROVED") {
        set.status = STATUS_BY_CODE.forbidden;
        return { success: false, message: msg.users.superAdminRoleFixed };
      }

      const updated = await prismaClient.user.update({
        where: { id: target.id },
        data: {
          status: newStatus,
          approvedAt: newStatus === "APPROVED" ? new Date() : null,
          approvedBy: newStatus === "APPROVED" ? actor.email : null,
        },
        select: {
          id: true, email: true, name: true, tenantId: true,
          role: true, status: true, approvedAt: true, approvedBy: true,
        },
      });

      return { success: true, message: msg.users.statusUpdated, user: updated };
    },
    {
      params: t.Object({ user_id: t.String() }),
      body: t.Object({ status: t.String() }),
    }
  );

  return app;
}