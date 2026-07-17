/**
 * Settings Routes — personal profile/preferences, plus the tenant plan and the
 * system overview.
 *
 * The personal tier is real: it reads and writes the caller's own `User` row
 * (name, avatar) and their notification preferences (a JSON column). Every
 * call is scoped by `resolveCallerScope`, so a caller may only touch their own
 * settings — an OWNER may act on another account's behalf, which is the one
 * exception the resolver already states. These routes used to answer for any
 * `:userId` with no authentication at all; the scope is what closes that.
 *
 * The tenant plan (`/settings/admin`) is display-only: it reports the limits the
 * product ships with, gated to tenant admins. Persisting it as real billing is a
 * separate piece of work (see docs/plans/settings-restructure.md).
 *
 * The deployment tier (`/settings/owner`) is real and writable: it owns the
 * logging policy, persisted as a row and applied on write. With no target it
 * edits the deployment default every tenant inherits; with `?user_id=` naming an
 * account it edits that account's tenant policy, which is how the owner
 * configures logging per admin. It is gated to owners because changing a
 * tenant's logging is an owner's job, not the tenant admin's.
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import {
  logInfo,
  peekLoggingPolicy,
  peekTenantLoggingPolicy,
  setLoggingPolicy,
  setTenantLoggingPolicy,
  logError,
} from "../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { APP_VERSION } from "../../domain/app-version";
import {
  resolveCallerScope,
  resolveAdminScope,
  resolveOwnerScope,
  scopeDepsFor,
  type ScopeTenantPort,
} from "../../application/tenancy/caller-scope";
import { denialResponse } from "../http/denial";
import {
  accounts,
  type AccountProfile,
  type ProfileUpdate,
} from "../../infrastructure/persistence/repositories/account-repository";
import {
  createDeploymentSettingsStore,
  type DeploymentSettingsStore,
} from "../../infrastructure/persistence/repositories/deployment-settings-repository";

interface NotificationPrefs {
  emailNotifications: boolean;
  pushNotifications: boolean;
  digestFrequency: string;
}

const DEFAULT_NOTIFICATIONS: NotificationPrefs = {
  emailNotifications: true,
  pushNotifications: true,
  digestFrequency: "weekly",
};

function parsePreferences(json: string | null): NotificationPrefs {
  if (!json) return { ...DEFAULT_NOTIFICATIONS };
  try {
    const parsed = JSON.parse(json) as Partial<NotificationPrefs>;
    return {
      emailNotifications:
        typeof parsed.emailNotifications === "boolean"
          ? parsed.emailNotifications
          : DEFAULT_NOTIFICATIONS.emailNotifications,
      pushNotifications:
        typeof parsed.pushNotifications === "boolean"
          ? parsed.pushNotifications
          : DEFAULT_NOTIFICATIONS.pushNotifications,
      digestFrequency:
        typeof parsed.digestFrequency === "string"
          ? parsed.digestFrequency
          : DEFAULT_NOTIFICATIONS.digestFrequency,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATIONS };
  }
}

function toSettings(profile: AccountProfile) {
  return {
    userId: profile.id,
    name: profile.name,
    email: profile.email,
    avatarUrl: profile.avatarUrl,
    ...parsePreferences(profile.preferencesJson),
  };
}

/** The read-only shape a guest (no account row) sees, so the UI still renders. */
function guestSettings(userId: string) {
  return {
    userId,
    name: null,
    email: "",
    avatarUrl: null,
    ...DEFAULT_NOTIFICATIONS,
  };
}

export const createSettingsRoutes = (
  app: DecoratedApp,
  weaviateService: ScopeTenantPort,
  deploymentStore: DeploymentSettingsStore = createDeploymentSettingsStore(),
) => {
  const scopeDeps = scopeDepsFor(weaviateService);

  // ============================================
  // USER SETTINGS — personal profile & preferences
  // ============================================

  const s1 = app.get("/settings/user/:userId", async ({ params, headers, set }) => {
    try {
      const scoped = await resolveCallerScope(
        { authorization: headers.authorization, claimedUserId: params.userId, action: "read" },
        scopeDeps,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);

      const profile = await accounts.findProfile(scoped.scope.userId);
      // A guest names a fingerprint, not an account: there is no row to read, so
      // they get the read-only defaults rather than an error.
      if (!profile) {
        return { success: true, settings: guestSettings(scoped.scope.userId) };
      }
      return { success: true, settings: toSettings(profile) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logError("❌ Error fetching user settings:", message);
      set.status = STATUS_BY_CODE.internal;
      return { success: false, error: message };
    }
  });

  const s2 = s1.patch(
    "/settings/user/:userId",
    async ({ params, body, headers, set }) => {
      try {
        const scoped = await resolveCallerScope(
          { authorization: headers.authorization, claimedUserId: params.userId, action: "write" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);

        const profile = await accounts.findProfile(scoped.scope.userId);
        if (!profile) {
          set.status = STATUS_BY_CODE.not_found;
          return { success: false, error: "Account not found" };
        }

        const data: ProfileUpdate = {};
        if (body.name !== undefined) data.name = body.name;
        if (body.avatarUrl !== undefined) data.avatarUrl = body.avatarUrl;

        const prefs = parsePreferences(profile.preferencesJson);
        let prefsChanged = false;
        if (body.emailNotifications !== undefined) {
          prefs.emailNotifications = body.emailNotifications;
          prefsChanged = true;
        }
        if (body.pushNotifications !== undefined) {
          prefs.pushNotifications = body.pushNotifications;
          prefsChanged = true;
        }
        if (body.digestFrequency !== undefined) {
          prefs.digestFrequency = body.digestFrequency;
          prefsChanged = true;
        }
        if (prefsChanged) data.preferencesJson = JSON.stringify(prefs);

        const updated = await accounts.updateProfile(scoped.scope.userId, data);
        logInfo(`👤 Updated personal settings for ${scoped.scope.userId}`);
        return { success: true, settings: toSettings(updated) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError("❌ Error updating user settings:", message);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: message };
      }
    },
    {
      body: t.Object({
        name: t.Optional(t.Union([t.String(), t.Null()])),
        avatarUrl: t.Optional(t.Union([t.String(), t.Null()])),
        emailNotifications: t.Optional(t.Boolean()),
        pushNotifications: t.Optional(t.Boolean()),
        digestFrequency: t.Optional(t.String()),
      }),
    },
  );

  // ============================================
  // ADMIN SETTINGS — tenant plan & limits (display-only)
  // ============================================

  /** Gate to a tenant admin acting on their own tenant (OWNER may cross). */
  async function adminScope(headers: { authorization?: string }, tenantId: string, write: boolean) {
    const scoped = await resolveAdminScope(
      { authorization: headers.authorization, action: write ? "write" : "read" },
      scopeDeps,
    );
    if (!scoped.ok) return scoped;
    if (!scoped.scope.isOwner && scoped.scope.tenantId !== tenantId) {
      return { ok: false as const, denial: "tenant_mismatch" as const };
    }
    return scoped;
  }

  const s3 = s2.get("/settings/admin/:tenantId", async ({ params, headers, set }) => {
    try {
      const { tenantId } = params;
      const scoped = await adminScope(headers, tenantId, false);
      if (!scoped.ok) return denialResponse(scoped.denial);

      return {
        success: true,
        settings: {
          id: `admin-settings-${tenantId}`,
          tenantId,
          tenantName: "Default Tenant",
          maxKnowledgeBaseSize: 100,
          maxUsersPerTenant: 100,
          maxCollectionsPerUser: 50,
          allowExternalDataSources: true,
          allowCustomIntegrations: true,
          allowPublicCollections: false,
          requireTwoFactor: false,
          monthlyTokenLimit: 1000000,
          storageQuota: 500,
          apiCallsLimit: 100000,
          maxConcurrentRequests: 100,
          enabledFeatures: [],
          disabledFeatures: [],
          betaFeatures: false,
          sessionTimeout: 3600,
          auditLogging: true,
          retentionDays: 90,
          gdprCompliant: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logError("❌ Error fetching admin settings:", message);
      set.status = STATUS_BY_CODE.internal;
      return { success: false, error: message };
    }
  });

  const s4 = s3.patch(
    "/settings/admin/:tenantId",
    async ({ params, body, headers, set }) => {
      try {
        const { tenantId } = params;
        const scoped = await adminScope(headers, tenantId, true);
        if (!scoped.ok) return denialResponse(scoped.denial);

        // Display-only: the plan is not yet a persisted billing record.
        return {
          success: true,
          settings: {
            id: `admin-settings-${tenantId}`,
            tenantId,
            ...body,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError("❌ Error updating admin settings:", message);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: message };
      }
    },
    {
      body: t.Object({
        tenantName: t.Optional(t.String()),
        maxKnowledgeBaseSize: t.Optional(t.Number()),
        maxUsersPerTenant: t.Optional(t.Number()),
        maxCollectionsPerUser: t.Optional(t.Number()),
        allowExternalDataSources: t.Optional(t.Boolean()),
        allowCustomIntegrations: t.Optional(t.Boolean()),
        allowPublicCollections: t.Optional(t.Boolean()),
        requireTwoFactor: t.Optional(t.Boolean()),
        monthlyTokenLimit: t.Optional(t.Number()),
        storageQuota: t.Optional(t.Number()),
        apiCallsLimit: t.Optional(t.Number()),
        maxConcurrentRequests: t.Optional(t.Number()),
        enabledFeatures: t.Optional(t.Array(t.String())),
        disabledFeatures: t.Optional(t.Array(t.String())),
        betaFeatures: t.Optional(t.Boolean()),
        sessionTimeout: t.Optional(t.Number()),
        auditLogging: t.Optional(t.Boolean()),
        retentionDays: t.Optional(t.Number()),
        gdprCompliant: t.Optional(t.Boolean()),
      }),
    },
  );

  // ============================================
  // OWNER SETTINGS — the deployment's own behaviour
  // ============================================

  /**
   * What the panel reads: the policy in force for the target, plus the build it
   * belongs to.
   *
   * The policy comes from the logger rather than from the row, so what the owner
   * sees is what that target's log lines are being filtered by. The row is the
   * persistence behind it, not a second opinion. No target means the deployment
   * default; a tenant id means that tenant's own policy (or the default it
   * inherits when it has none).
   */
  const ownerSettings = (tenantId?: string | null) => ({
    ...(tenantId ? peekTenantLoggingPolicy(tenantId) : peekLoggingPolicy()),
    systemVersion: APP_VERSION,
    environment: process.env.NODE_ENV || "development",
  });

  const s5 = s4.get(
    "/settings/owner",
    async ({ headers, query, set }) => {
      try {
        const scoped = await resolveOwnerScope(
          { authorization: headers.authorization, claimedUserId: query.user_id, action: "read" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);

        return { success: true, settings: ownerSettings(scoped.scope.tenantId) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError("❌ Error fetching owner settings:", message);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: message };
      }
    },
    {
      // The account whose tenant the owner is inspecting. Absent means the
      // deployment default. The resolver turns it into a tenant id and refuses a
      // non-owner naming anyone, so this is not a way to read across tenants.
      query: t.Object({ user_id: t.Optional(t.String()) }),
    },
  );

  const s6 = s5.patch(
    "/settings/owner",
    async ({ body, headers, query, set }) => {
      try {
        const scoped = await resolveOwnerScope(
          { authorization: headers.authorization, claimedUserId: query.user_id, action: "write" },
          scopeDeps,
        );
        if (!scoped.ok) return denialResponse(scoped.denial);

        // Persisted first: a level that governs this process but not the next
        // boot is a setting that silently reverts. The policy is applied only
        // once the row has taken it. A target tenant writes its own row and
        // policy; no target writes the deployment default every tenant inherits.
        const target = scoped.scope.tenantId;
        const persisted = await deploymentStore.write(body, target ?? undefined);
        if (target) setTenantLoggingPolicy(target, persisted);
        else setLoggingPolicy(persisted);
        logInfo(`🔧 Logging set to ${persisted.loggingLevel} for ${target ?? "the deployment"}`);

        return { success: true, settings: ownerSettings(target) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError("❌ Error updating owner settings:", message);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: message };
      }
    },
    {
      query: t.Object({ user_id: t.Optional(t.String()) }),
      // Closed, and narrowed to what the deployment honours. The stub accepted
      // twenty fields and enforced none of them; a writable field with nothing
      // behind it is the defect this route was rewritten to remove.
      body: t.Object(
        {
          // Written out rather than mapped over LOG_LEVELS: Eden derives a
          // mapped union's member type as `undefined`, so the client could not
          // send a level at all. The route test iterates LOG_LEVELS, so a
          // divergence between the two lists fails there.
          loggingLevel: t.Optional(
            t.Union([t.Literal("debug"), t.Literal("info"), t.Literal("warn"), t.Literal("error")]),
          ),
          enableDetailedLogging: t.Optional(t.Boolean()),
        },
        { additionalProperties: false },
      ),
    },
  );

  return s6;
};
