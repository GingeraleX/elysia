/**
 * Settings Routes - User, Admin, and Owner settings endpoints
 * Handles multi-tiered settings system with role-based access control
 */

import { Elysia, t } from "elysia";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export const createSettingsRoutes = (app: Elysia) => {
  // ============================================
  // USER SETTINGS
  // ============================================

  /**
   * Get user settings
   * GET /settings/user/:userId
   */
  app.get("/settings/user/:userId", async ({ params }) => {
    try {
      const { userId } = params;

      let settings = await prisma.userSettings.findUnique({
        where: { userId },
      });

      // Create default settings if not exists
      if (!settings) {
        settings = await prisma.userSettings.create({
          data: {
            userId,
            language: "en",
            theme: "dark",
            notifications: true,
            emailNotifications: true,
            twoFactorEnabled: false,
          },
        });
      }

      return { success: true, settings };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  /**
   * Update user settings
   * PATCH /settings/user/:userId
   */
  app.patch(
    "/settings/user/:userId",
    async ({ params, body }) => {
      try {
        const { userId } = params;
        const data = body as Record<string, any>;

        const settings = await prisma.userSettings.update({
          where: { userId },
          data: {
            language: data.language,
            theme: data.theme,
            notifications: data.notifications,
            emailNotifications: data.emailNotifications,
            twoFactorEnabled: data.twoFactorEnabled,
          },
        });

        return { success: true, settings };
      } catch (error: any) {
        return { success: false, error: error.message };
      }
    },
    {
      body: t.Object({
        language: t.Optional(t.String()),
        theme: t.Optional(t.String()),
        notifications: t.Optional(t.Boolean()),
        emailNotifications: t.Optional(t.Boolean()),
        twoFactorEnabled: t.Optional(t.Boolean()),
      }),
    }
  );

  // ============================================
  // ADMIN SETTINGS
  // ============================================

  /**
   * Get admin settings for a tenant
   * GET /settings/admin/:tenantId
   */
  app.get("/settings/admin/:tenantId", async ({ params }) => {
    try {
      const { tenantId } = params;

      let settings = await prisma.adminSettings.findUnique({
        where: { tenantId },
      });

      // Create default settings if not exists
      if (!settings) {
        settings = await prisma.adminSettings.create({
          data: {
            tenantId,
            maxUsers: 100,
            maxStorage: 1000000,
            dataRetention: 90,
            allowExternalApis: false,
            auditLogging: true,
          },
        });
      }

      return { success: true, settings };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  /**
   * Update admin settings
   * PATCH /settings/admin/:tenantId
   */
  app.patch(
    "/settings/admin/:tenantId",
    async ({ params, body }) => {
      try {
        const { tenantId } = params;
        const data = body as Record<string, any>;

        const settings = await prisma.adminSettings.update({
          where: { tenantId },
          data: {
            maxUsers: data.maxUsers,
            maxStorage: data.maxStorage,
            dataRetention: data.dataRetention,
            allowExternalApis: data.allowExternalApis,
            auditLogging: data.auditLogging,
          },
        });

        return { success: true, settings };
      } catch (error: any) {
        return { success: false, error: error.message };
      }
    },
    {
      body: t.Object({
        maxUsers: t.Optional(t.Number()),
        maxStorage: t.Optional(t.Number()),
        dataRetention: t.Optional(t.Number()),
        allowExternalApis: t.Optional(t.Boolean()),
        auditLogging: t.Optional(t.Boolean()),
      }),
    }
  );

  // ============================================
  // OWNER SETTINGS
  // ============================================

  /**
   * Get owner settings
   * GET /settings/owner
   */
  app.get("/settings/owner", async () => {
    try {
      let settings = await prisma.ownerSettings.findFirst();

      // Create default settings if not exists
      if (!settings) {
        settings = await prisma.ownerSettings.create({
          data: {
            maintenanceMode: false,
            globalMaxTokensPerMonth: 1000000,
          },
        });
      }

      return { success: true, settings };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  /**
   * Update owner settings
   * PATCH /settings/owner
   */
  app.patch(
    "/settings/owner",
    async ({ body }) => {
      try {
        const data = body as Record<string, any>;

        const ownerSettings = await prisma.ownerSettings.findFirst();
        if (!ownerSettings) {
          return { success: false, error: "Owner settings not found" };
        }

        const settings = await prisma.ownerSettings.update({
          where: { id: ownerSettings.id },
          data: {
            updateEndpoint: data.updateEndpoint,
            structuralConfig: data.structuralConfig,
            saasConfig: data.saasConfig,
            maintenanceMode: data.maintenanceMode,
            globalMaxTokensPerMonth: data.globalMaxTokensPerMonth,
          },
        });

        return { success: true, settings };
      } catch (error: any) {
        return { success: false, error: error.message };
      }
    },
    {
      body: t.Object({
        updateEndpoint: t.Optional(t.String()),
        structuralConfig: t.Optional(t.Unknown()),
        saasConfig: t.Optional(t.Unknown()),
        maintenanceMode: t.Optional(t.Boolean()),
        globalMaxTokensPerMonth: t.Optional(t.Number()),
      }),
    }
  );

  return app;
};

export default createSettingsRoutes;

