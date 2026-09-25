/**
 * Tenant Member Routes — the admin's invite links and member lifecycle.
 *
 * An invite is an open link: anyone holding it may register into the admin's
 * tenant, landing as a PENDING USER until the admin approves them here. That
 * is the answer to a copyable link being forwarded against the admin's will —
 * the link grants a place in the approval queue, never access.
 *
 * Every route is gated to a tenant admin (ADMIN or OWNER) acting on their own
 * tenant, and the member writes additionally refuse anything but a simple
 * USER of that tenant: an admin cannot demote, lock out or remove a peer,
 * themselves, or an allowlisted super-admin. Those stay OWNER-only decisions
 * on the Users & Roles page.
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import type { ConversationPort, FeedbackVotesPort, TenantPort } from "./route-deps";
import {
  resolveAdminScope,
  scopeDepsFor,
  type AdminScope,
} from "../../application/tenancy/caller-scope";
import { generateInviteToken, inviteExpiresAt, inviteState } from "../../application/auth/invite";
import { detectLocale, getMessages, type Messages } from "../../domain/locales";
import { denialResponse } from "../http/denial";
import { STATUS_BY_CODE } from "../http/errors";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import { invites } from "../../infrastructure/persistence/repositories/invite-repository";
import { isSuperAdminEmail } from "../middleware/super-admin";

const ASSIGNABLE_STATUSES = ["PENDING", "APPROVED", "REJECTED"];

type MemberTarget = { ok: true; email: string } | { ok: false; status: number; message: string };

/**
 * The one guard every member write shares: the target must be a simple USER
 * of the acting admin's own tenant, never the admin themselves and never an
 * allowlisted account. Read from the fresh PostgreSQL row, like every other
 * authorization decision in the application.
 */
async function resolveMemberTarget(
  scope: AdminScope,
  userId: string,
  msg: Messages,
): Promise<MemberTarget> {
  const target = await accounts.findById(userId);
  if (!target) {
    return { ok: false, status: STATUS_BY_CODE.not_found, message: msg.users.userNotFound };
  }
  if (target.id === scope.userId) {
    return { ok: false, status: STATUS_BY_CODE.invalid_input, message: msg.users.selfTarget };
  }
  if (target.tenantId !== scope.tenantId) {
    return { ok: false, status: STATUS_BY_CODE.forbidden, message: msg.users.notYourMember };
  }
  if (isSuperAdminEmail(target.email)) {
    return { ok: false, status: STATUS_BY_CODE.forbidden, message: msg.users.superAdminRoleFixed };
  }
  if (String(target.role || "").toUpperCase() !== "USER") {
    return { ok: false, status: STATUS_BY_CODE.forbidden, message: msg.users.memberRoleFixed };
  }
  return { ok: true, email: target.email };
}

export function createTenantMemberRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConversationPort & FeedbackVotesPort,
) {
  const scopeDeps = scopeDepsFor(weaviateService);

  // Mint an invite link. The plaintext token is returned exactly once — the
  // table stores only its hash, so even a database dump cannot rebuild links.
  const m1 = app.post("/admin/tenant/invites", async ({ headers, set }) => {
    try {
      const scoped = await resolveAdminScope(
        { authorization: headers.authorization, action: "write" },
        scopeDeps,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);
      const { tenantId, userId } = scoped.scope;

      const { token, tokenHash } = generateInviteToken();
      const expiresAt = inviteExpiresAt();
      const invite = await invites.create({
        tokenHash,
        tenantId,
        invitedBy: userId,
        expiresAt,
      });

      return {
        success: true,
        invite: { id: invite.id, token, expiresAt: expiresAt.toISOString(), state: "active" },
      };
    } catch (error) {
      set.status = STATUS_BY_CODE.internal;
      return { success: false, error: String(error) };
    }
  });

  // The tenant's invites and what became of each. Never carries the token.
  const m2 = m1.get("/admin/tenant/invites", async ({ headers, set }) => {
    try {
      const scoped = await resolveAdminScope(
        { authorization: headers.authorization, action: "read" },
        scopeDeps,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);

      const rows = await invites.listByTenant(scoped.scope.tenantId);
      return {
        success: true,
        invites: rows.map((row) => ({
          id: row.id,
          state: inviteState(row),
          createdAt: row.createdAt.toISOString(),
          expiresAt: row.expiresAt.toISOString(),
          usedAt: row.usedAt?.toISOString() ?? null,
          revokedAt: row.revokedAt?.toISOString() ?? null,
        })),
      };
    } catch (error) {
      set.status = STATUS_BY_CODE.internal;
      return { success: false, error: String(error), invites: [] };
    }
  });

  // Revoke an unused link of the caller's own tenant. A used link is history,
  // not something to revoke — the conditional update refuses it.
  const m3 = m2.delete(
    "/admin/tenant/invites/:invite_id",
    async ({ params, headers, set }) => {
      try {
        const scoped = await resolveAdminScope(
          { authorization: headers.authorization, action: "write" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);

        const revoked = await invites.revoke(params.invite_id, scoped.scope.tenantId);
        if (!revoked) {
          set.status = STATUS_BY_CODE.not_found;
          return { success: false, error: "Invite not found, already used or already revoked" };
        }
        return { success: true };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error) };
      }
    },
    { params: t.Object({ invite_id: t.String() }) },
  );

  // Approve / reject / re-queue a member of the caller's tenant.
  const m4 = m3.patch(
    "/admin/tenant/users/:user_id/status",
    async ({ params, body, headers, set }) => {
      const msg = getMessages(detectLocale(headers["accept-language"]));
      try {
        const scoped = await resolveAdminScope(
          { authorization: headers.authorization, action: "write" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);

        const newStatus = String(body.status || "").toUpperCase();
        if (!ASSIGNABLE_STATUSES.includes(newStatus)) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { success: false, message: msg.users.invalidStatus };
        }

        const target = await resolveMemberTarget(scoped.scope, params.user_id, msg);
        if (!target.ok) {
          set.status = target.status;
          return { success: false, message: target.message };
        }

        const actor = await accounts.findById(scoped.scope.userId);
        const updated = await accounts.setStatus(params.user_id, {
          status: newStatus,
          approvedAt: newStatus === "APPROVED" ? new Date() : null,
          approvedBy: newStatus === "APPROVED" ? (actor?.email ?? scoped.scope.userId) : null,
        });
        return { success: true, message: msg.users.statusUpdated, user: updated };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, message: String(error) };
      }
    },
    {
      params: t.Object({ user_id: t.String() }),
      body: t.Object({ status: t.String() }),
    },
  );

  // Remove a member: the account, its sessions and grants (PostgreSQL
  // cascades), the Weaviate membership, and the transcripts and votes the
  // member leaves behind — a removed member's answers must not stay readable.
  const m5 = m4.delete(
    "/admin/tenant/users/:user_id",
    async ({ params, headers, set }) => {
      const msg = getMessages(detectLocale(headers["accept-language"]));
      try {
        const scoped = await resolveAdminScope(
          { authorization: headers.authorization, action: "write" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);
        const { tenantId } = scoped.scope;

        const target = await resolveMemberTarget(scoped.scope, params.user_id, msg);
        if (!target.ok) {
          set.status = target.status;
          return { success: false, message: target.message };
        }

        // Weaviate first, account last: a storage failure leaves the account
        // in place so the removal can be retried, never half-gone.
        await weaviateService.removeUserFromTenant(params.user_id, tenantId);
        await weaviateService.deleteConversationsForUser(params.user_id, tenantId);
        await weaviateService.deleteFeedbackForUser(params.user_id);
        await accounts.remove(params.user_id);

        return { success: true, message: msg.users.memberRemoved };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, message: String(error) };
      }
    },
    { params: t.Object({ user_id: t.String() }) },
  );

  return m5;
}
