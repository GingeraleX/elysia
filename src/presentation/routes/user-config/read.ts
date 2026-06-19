/**
 * Config READ routes — the four GETs the settings screen uses to render
 * an existing tenant's configuration.
 *
 * Extracted from `user-config.ts` alongside the write group so the read
 * path has no import on the write path and vice versa; a change to the
 * save handler cannot break a listing. Every route here addresses a user
 * id and resolves the tenant through `getUserTenants`, which is what the
 * four have in common.
 *
 * `/user/config/:user_id/:config_id` and its `/load` alias are byte-for-byte
 * identical apart from the `warnings` array they populate on failure — the
 * alias is kept for old clients and will be retired in its own commit, not
 * folded into the split.
 *
 * Chained factory: no return type annotation (see `guest-collections.ts`).
 */
import type { DecoratedApp } from "../../../app/base";
import type { ConfigPort, TenantPort } from "../route-deps";
import { defaultBackendConfig, defaultFrontendConfig } from "../../../domain/config/defaults";
import { STATUS_BY_CODE } from "../../http/errors";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { logInfo } from "../../../shared/pipeline-logger";
import { firstTenantId } from "./tenant-scope";

export function createUserConfigReadRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConfigPort,
  runtime: RuntimeState,
) {
  return (
    app
      // Get user config list
      .get("/user/config/:user_id/list", async ({ params, set }) => {
        try {
          const { user_id } = params;
          logInfo(`\n📋 FETCHING CONFIGS FOR USER: ${user_id}`);

          const userTenants = await weaviateService.getUserTenants(user_id);
          const tenantId = firstTenantId(userTenants);
          if (tenantId === null) {
            return { success: true, error: "", configs: [], warnings: ["User has no tenants"] };
          }

          const configs = await weaviateService.getTenantConfigs(tenantId);

          const formattedConfigs = configs.map(
            (cfg: {
              uuid?: string;
              config_name?: string;
              is_default?: boolean;
              updated_at?: string;
            }) => ({
              config_id: cfg.uuid,
              name: cfg.config_name || "Default Configuration",
              default: cfg.is_default ?? false,
              last_update_time: cfg.updated_at || new Date().toISOString(),
            }),
          );

          // Deduplicate by config_id
          const seen = new Set();
          const unique = formattedConfigs.filter((c) => {
            if (seen.has(c.config_id)) return false;
            seen.add(c.config_id);
            return true;
          });

          return { success: true, error: "", configs: unique, warnings: [] };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to get configs";
          console.error("❌ Error fetching configs:", message);
          set.status = STATUS_BY_CODE.internal;
          return { success: false, error: message, configs: [], warnings: [] };
        }
      })

      // Get current user config (default/active)
      .get("/user/config/:user_id", async ({ params, set }) => {
        try {
          const { user_id } = params;
          logInfo(`\n📖 FETCHING CURRENT CONFIG FOR USER: ${user_id}`);

          const userTenants = await weaviateService.getUserTenants(user_id);
          const tenantId = firstTenantId(userTenants);
          if (tenantId === null) {
            const cfg = defaultBackendConfig(`guest-config-${user_id}`);
            const fe = defaultFrontendConfig();
            return { error: "", config: cfg, frontend_config: fe };
          }

          const configs = await weaviateService.getTenantConfigs(tenantId);
          const defaultMeta =
            configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];

          if (defaultMeta?.uuid) {
            const loaded = await weaviateService.getTenantConfig(defaultMeta.uuid);
            if (loaded) {
              runtime.syncFromSettings(loaded.backend?.settings);
              return { error: "", config: loaded.backend, frontend_config: loaded.frontend };
            }
          }

          const cfg = defaultBackendConfig(`config-${tenantId}-default`);
          const fe = defaultFrontendConfig();
          return { error: "", config: cfg, frontend_config: fe };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to get config";
          console.error("❌ Error fetching current config:", message);
          set.status = STATUS_BY_CODE.internal;
          return { error: message, config: null, frontend_config: null };
        }
      })

      // Get single config by ID
      .get("/user/config/:user_id/:config_id", async ({ params, set }) => {
        try {
          const { config_id } = params;
          logInfo(`\n📖 FETCHING CONFIG: ${config_id}`);

          const loaded = await weaviateService.getTenantConfig(config_id);
          if (!loaded) {
            set.status = STATUS_BY_CODE.not_found;
            return {
              success: false,
              error: "Config not found",
              config: null,
              frontend_config: null,
              warnings: [],
            };
          }

          runtime.syncFromSettings(loaded.backend?.settings);
          return {
            success: true,
            error: "",
            config: loaded.backend,
            frontend_config: loaded.frontend,
            warnings: [],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to get config";
          console.error("❌ Error fetching config:", message);
          set.status = STATUS_BY_CODE.internal;
          return {
            success: false,
            error: message,
            config: null,
            frontend_config: null,
            warnings: [],
          };
        }
      })

      // Load config endpoint (alias - loads and returns full config)
      .get("/user/config/:user_id/:config_id/load", async ({ params, set }) => {
        try {
          const { user_id, config_id } = params;
          logInfo(`\n📖 LOADING CONFIG: ${config_id} for user: ${user_id}`);

          const loaded = await weaviateService.getTenantConfig(config_id);
          if (!loaded) {
            set.status = STATUS_BY_CODE.not_found;
            return {
              success: false,
              error: "Config not found",
              config: null,
              frontend_config: null,
              warnings: ["Config not found"],
            };
          }

          runtime.syncFromSettings(loaded.backend?.settings);
          return {
            success: true,
            error: "",
            config: loaded.backend,
            frontend_config: loaded.frontend,
            warnings: [],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to load config";
          console.error("❌ Error loading config:", message);
          set.status = STATUS_BY_CODE.internal;
          return {
            success: false,
            error: message,
            config: null,
            frontend_config: null,
            warnings: [message],
          };
        }
      })
  );
}
