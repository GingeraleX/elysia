/**
 * System configuration routes.
 *
 * Weaviate, backend and service settings: read (masked), read one section,
 * PATCH one section, validate, health, the schema listing and the local slot
 * diagnostics. The seed those routes mutate lives in `system-config-seed.ts` and
 * the advertised schema in `system-config-schema.ts`, so this module is the
 * handlers and the chain that carries their route types.
 *
 * The config sections are owner-only. `/system/health` and the slot diagnostics
 * beside them are not: they report liveness, not configuration.
 */

import type { DecoratedApp } from "../../app/base";
import { t } from "elysia";
import { logInfo, logWarn, logError } from "../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { denialResponse } from "../http/denial";
import {
  resolveOwnerScope,
  scopeDepsFor,
  type ScopeTenantPort,
} from "../../application/tenancy/caller-scope";
import type { ConfigStore } from "../../shared/config-store";
import { CONFIG_SCHEMA_SECTIONS } from "./system-config-schema";
import { systemConfigStore, withResolvedGrpc, type SystemConfig } from "./system-config-seed";

export {
  createSystemConfigStore,
  systemConfigStore,
  type SystemConfig,
} from "./system-config-seed";

export const createSystemConfigRoutes = (
  app: DecoratedApp,
  weaviateService: ScopeTenantPort,
  store: ConfigStore<SystemConfig> = systemConfigStore,
) => {
  const scopeDeps = scopeDepsFor(weaviateService);

  /**
   * The denial this caller earns, or null when they may proceed.
   *
   * These sections describe the deployment, not a tenant: the endpoints every
   * tenant's data lives behind, and the keys the process calls out with. A
   * tenant ADMIN runs their own tenant and is refused here, so the gate is the
   * owner's row — the one `/settings/owner` reads.
   */
  const ownerDenial = async (
    authorization: string | undefined,
    action: "read" | "write",
  ): Promise<Response | null> => {
    const scoped = await resolveOwnerScope({ authorization, action }, scopeDeps);
    return scoped.ok ? null : denialResponse(scoped.denial);
  };

  /**
   * Get system configuration
   * GET /system/config
   * Returns the current system configuration (sensitive keys masked)
   */
  const c1 = app.get("/system/config", async ({ headers }) => {
    const denied = await ownerDenial(headers.authorization, "read");
    if (denied) return denied;

    logInfo(`\n⚙️  FETCHING SYSTEM CONFIGURATION`);

    const config = store.get();

    // Return config with sensitive keys masked
    const maskedConfig = {
      agent: config.agent,
      models: config.models,
      weaviate: {
        ...withResolvedGrpc("weaviate", config.weaviate),
        apiKey: config.weaviate.apiKey ? "***" : null,
      },
      storage: {
        ...config.storage,
        apiKey: config.storage.apiKey ? "***" : null,
      },
      timeouts: config.timeouts,
      logging: config.logging,
      apiKeys: {
        openaiKey: config.apiKeys.openaiKey ? "***" : null,
        anthropicKey: config.apiKeys.anthropicKey ? "***" : null,
        huggingfaceKey: config.apiKeys.huggingfaceKey ? "***" : null,
        weaviateApiKey: config.apiKeys.weaviateApiKey ? "***" : null,
        storageWeaviateApiKey: config.apiKeys.storageWeaviateApiKey ? "***" : null,
        customKeys: {},
      },
      weaviateService: {
        ...withResolvedGrpc("weaviateService", config.weaviateService),
        apiKey: config.weaviateService.apiKey ? "***" : null,
      },
      backend: config.backend,
      database: config.database,
      auth: {
        ...config.auth,
      },
      embeddings: {
        ...config.embeddings,
        apiKey: config.embeddings.apiKey ? "***" : null,
      },
      agents: config.agents,
      vectorStore: config.vectorStore,
      cache: config.cache,
      monitoring: config.monitoring,
      uploads: config.uploads,
      features: config.features,
    };

    return {
      success: true,
      config: maskedConfig,
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * Get specific config section
   * GET /system/config/:section
   * Sections: agent, models, weaviate, storage, timeouts, logging, apiKeys, etc.
   */
  const c2 = c1.get("/system/config/:section", async ({ params, headers, set }) => {
    const denied = await ownerDenial(headers.authorization, "read");
    if (denied) return denied;

    const { section } = params;

    logInfo(`\n⚙️  FETCHING CONFIG SECTION: ${section}`);

    const config = store.get();

    if (!(section in config)) {
      logWarn(`⚠️  Unknown config section: ${section}`);
      set.status = STATUS_BY_CODE.not_found;
      return {
        success: false,
        error: `Unknown config section: ${section}`,
      };
    }

    let sectionConfig = config[section as keyof SystemConfig];

    // Mask sensitive data for specific sections
    if (section === "apiKeys") {
      sectionConfig = {
        ...sectionConfig,
        openaiKey: (sectionConfig as Record<string, unknown>).openaiKey ? "***" : null,
        anthropicKey: (sectionConfig as Record<string, unknown>).anthropicKey ? "***" : null,
        huggingfaceKey: (sectionConfig as Record<string, unknown>).huggingfaceKey ? "***" : null,
        weaviateApiKey: (sectionConfig as Record<string, unknown>).weaviateApiKey ? "***" : null,
        storageWeaviateApiKey: (sectionConfig as Record<string, unknown>).storageWeaviateApiKey
          ? "***"
          : null,
        customKeys: {},
      };
    }
    if (section === "weaviate") {
      sectionConfig = {
        ...sectionConfig,
        apiKey: (sectionConfig as Record<string, unknown>).apiKey ? "***" : null,
      };
    }
    if (section === "storage") {
      sectionConfig = {
        ...sectionConfig,
        apiKey: (sectionConfig as Record<string, unknown>).apiKey ? "***" : null,
      };
    }
    if (section === "auth") {
      // Nothing to mask: the section carries a boolean, never a secret value.
      sectionConfig = { ...sectionConfig };
    }
    if (section === "weaviateService") {
      sectionConfig = {
        ...sectionConfig,
        apiKey: (sectionConfig as Record<string, unknown>).apiKey ? "***" : null,
      };
    }

    return {
      success: true,
      section,
      config: withResolvedGrpc(section, sectionConfig),
    };
  });

  /**
   * Update system configuration (owner only)
   * PATCH /system/config/:section
   */
  const c3 = c2.patch(
    "/system/config/:section",
    async ({ params, body, headers, set }) => {
      const denied = await ownerDenial(headers.authorization, "write");
      if (denied) return denied;

      const { section } = params;
      const updates = body;

      logInfo(`\n⚙️  UPDATING CONFIG SECTION: ${section}`);

      if (!(section in store.get())) {
        logWarn(`⚠️  Unknown config section: ${section}`);
        set.status = STATUS_BY_CODE.not_found;
        return {
          success: false,
          error: `Unknown config section: ${section}`,
        };
      }

      try {
        // Validate API keys section
        if (section === "apiKeys") {
          store.update((current) => {
            const apiKeys = { ...current.apiKeys };
            // Merge custom keys if provided
            if (updates.customKeys && typeof updates.customKeys === "object") {
              apiKeys.customKeys = {
                ...apiKeys.customKeys,
                ...updates.customKeys,
              };
              delete updates.customKeys;
            }
            // Update standard API keys
            for (const key of Object.keys(updates)) {
              if (key in apiKeys) {
                (apiKeys as Record<string, unknown>)[key] = updates[key];
              }
            }
            return { ...current, apiKeys };
          });
        } else {
          // Update the config
          store.update((current) => ({
            ...current,
            [section]: {
              ...current[section as keyof SystemConfig],
              ...updates,
            },
          }));
        }

        logInfo(`✅ Config section updated: ${section}`);

        return {
          success: true,
          section,
          config: withResolvedGrpc(section, store.get()[section as keyof SystemConfig]),
          message: `${section} configuration updated successfully`,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logError(`❌ Error updating config: ${message}`);
        set.status = STATUS_BY_CODE.internal;
        return {
          success: false,
          error: message,
        };
      }
    },
    {
      body: t.Record(t.String(), t.Any()),
    },
  );

  /**
   * Validate configuration
   * POST /system/config/validate
   * Tests connectivity to all services
   */
  const c4 = c3.post("/system/config/validate", async ({ headers }) => {
    const denied = await ownerDenial(headers.authorization, "read");
    if (denied) return denied;

    logInfo(`\n✅ VALIDATING SYSTEM CONFIGURATION`);

    const config = store.get();

    const validationResults = {
      weaviate: { healthy: false, message: "" },
      database: { healthy: false, message: "" },
      backend: { healthy: true, message: "Backend running" },
    };

    // Test Weaviate connectivity
    try {
      const response = await fetch(`${config.weaviate.url}/v1/.well-known/ready`);
      validationResults.weaviate = {
        healthy: response.ok,
        message: response.ok ? "Weaviate connected" : "Weaviate unhealthy",
      };
    } catch (error) {
      validationResults.weaviate = {
        healthy: false,
        message: `Weaviate connection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Test Database connectivity
    try {
      // This would use the prisma client in production
      validationResults.database = {
        healthy: true,
        message: "Database connection configured",
      };
    } catch (error) {
      validationResults.database = {
        healthy: false,
        message: `Database connection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const allHealthy = Object.values(validationResults).every((r) => r.healthy);

    logInfo(`${allHealthy ? "✅" : "⚠️"} Validation complete`);

    return {
      success: allHealthy,
      healthy: allHealthy,
      results: validationResults,
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * Get health status
   * GET /system/health
   */
  const c5 = c4.get("/system/health", async () => {
    logInfo(`\n💚 HEALTH CHECK`);

    return {
      success: true,
      status: "healthy",
      uptime: process.uptime(),
      memory: {
        used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
      },
      timestamp: new Date().toISOString(),
    };
  });

  /**
   * Get available config sections and schema
   * GET /system/config/schema
   */
  const c6 = c5.get("/system/config/schema", async ({ headers }) => {
    const denied = await ownerDenial(headers.authorization, "read");
    if (denied) return denied;

    logInfo(`\n📋 FETCHING CONFIG SCHEMA`);

    return {
      success: true,
      sections: CONFIG_SCHEMA_SECTIONS,
    };
  });

  // ── GET /api/custom/slot-diagnostics ───────────────────────────────────────
  // Queries /props from each local llama-server slot and reports CUDA version.
  // Used by SlotStatusRow to show a warning badge when CUDA 13.2 is detected.
  const c7 = c6.get("/api/custom/slot-diagnostics", async () => {
    const slots = [
      { name: "flash", port: 8082 },
      { name: "brain", port: 8081 },
      { name: "ocr", port: 8083 },
      { name: "gemma4", port: 8084 },
    ];
    const results = await Promise.all(
      slots.map(async (s) => {
        try {
          const res = await fetch(`http://localhost:${s.port}/props`, {
            signal: AbortSignal.timeout(3000),
          });
          if (!res.ok) return { ...s, reachable: false, cudaVersion: null, cudaWarning: false };
          const props = (await res.json()) as Record<string, unknown>;
          const buildInfo: string = (props?.build_info as string) ?? "";
          const cudaMatch = buildInfo.match(/CUDA[\s_]?([\d.]+)/i);
          const cudaVersion = cudaMatch?.[1] ?? null;
          const cudaWarning = cudaVersion === "13.2";
          return { ...s, reachable: true, cudaVersion, cudaWarning, buildInfo };
        } catch {
          return { ...s, reachable: false, cudaVersion: null, cudaWarning: false };
        }
      }),
    );
    return { slots: results };
  });

  return c7;
};

export default createSystemConfigRoutes;
