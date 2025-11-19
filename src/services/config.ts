/**
 * Multi-Tenancy Configuration Service
 * 
 * Handles tenant-scoped settings for Weaviate, LLM models, and access control.
 * Provides fallback defaults for guests with restricted access.
 * 
 * Three-tier permission system:
 * - OWNER: Platform super-admin (can manage all tenants)
 * - ADMIN: Tenant admin (can manage their tenant's config)
 * - MEMBER: Regular tenant user (read-only access to tenant config)
 */

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient() as any;

/**
 * Default configuration for guests (non-authenticated users)
 * Severely restricted for security
 */
export const GUEST_CONFIG = {
  weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
  weaviateApiKey: undefined,
  weaviateCollectionName: "public",
  weaviateTenancyField: "tenant_id",
  modelProvider: "openai",
  modelName: "gpt-3.5-turbo", // cheaper for guests
  modelApiKey: undefined,
  enableVectorSearch: false, // guests cannot search
  enableAiFeatures: false, // guests get no AI
  maxTokensPerRequest: 100, // minimal for guests
  maxDocumentsPerQuery: 5, // very limited
  canAccessExternalApis: false,
  canInviteUsers: false,
};

/**
 * Get configuration for a specific tenant
 * Creates default config if doesn't exist
 */
export async function getTenantConfig(tenantId: string) {
  let config = await prisma.tenantConfig.findUnique({
    where: { tenantId },
  });

  // Auto-create default config for tenant
  if (!config) {
    config = await prisma.tenantConfig.create({
      data: {
        tenantId,
        weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
        weaviateApiKey: process.env.WEAVIATE_API_KEY,
        modelApiKey: process.env.MODEL_API_KEY,
      },
    });
  }

  return config;
}

/**
 * Get guest configuration (for non-authenticated requests)
 */
export function getGuestConfig() {
  return GUEST_CONFIG;
}

/**
 * Update tenant configuration
 * Only OWNER or tenant ADMIN can update
 */
export async function updateTenantConfig(
  tenantId: string,
  userRole: string,
  userTenantId: string,
  updates: any
) {
  // Authorization check
  if (userRole !== "OWNER" && (userRole !== "ADMIN" || userTenantId !== tenantId)) {
    throw new Error("Unauthorized: Only OWNER or tenant ADMIN can update config");
  }

  return prisma.tenantConfig.upsert({
    where: { tenantId },
    create: { tenantId, ...updates },
    update: updates,
  });
}

/**
 * Build Weaviate WHERE clause for tenant filtering
 * Ensures queries are restricted to tenant's data only
 */
export function buildWeaviateTenancyFilter(
  config: any,
  tenantId: string
) {
  return {
    path: [config.weaviateTenancyField], // e.g., "tenant_id"
    operator: "Equal",
    valueString: tenantId,
  };
}

/**
 * Verify user has permission to access tenant
 */
export async function verifyTenantAccess(
  userId: string,
  requestedTenantId: string
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { tenant: true },
  });

  if (!user) {
    throw new Error("User not found");
  }

  // OWNER can access any tenant
  if (user.role === "OWNER") {
    return true;
  }

  // Others can only access their own tenant
  if (user.tenantId !== requestedTenantId) {
    throw new Error("Unauthorized: Cannot access other tenant's data");
  }

  return true;
}

/**
 * Get all accessible configs for a user
 * - OWNER: all tenant configs
 * - ADMIN/MEMBER: only their tenant config
 */
export async function getAccessibleConfigs(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
  });

  if (!user) {
    throw new Error("User not found");
  }

  if (user.role === "OWNER") {
    // OWNER sees all configs
    return prisma.tenantConfig.findMany();
  } else if (user.tenantId) {
    // Others see only their tenant's config
    return [await getTenantConfig(user.tenantId)];
  } else {
    return [];
  }
}

/**
 * Create configuration endpoint decorator
 * Automatically injects tenant config into request context
 */
export async function injectTenantConfig(
  userId?: string,
  tenantId?: string
) {
  try {
    // Authenticated user
    if (userId && tenantId) {
      await verifyTenantAccess(userId, tenantId);
      return await getTenantConfig(tenantId);
    }

    // Fall through to guest config
    return getGuestConfig();
  } catch (error) {
    // On error, return guest config
    console.warn("Config injection error:", error);
    return getGuestConfig();
  }
}

export default {
  getTenantConfig,
  getGuestConfig,
  updateTenantConfig,
  buildWeaviateTenancyFilter,
  verifyTenantAccess,
  getAccessibleConfigs,
  injectTenantConfig,
  GUEST_CONFIG,
};

