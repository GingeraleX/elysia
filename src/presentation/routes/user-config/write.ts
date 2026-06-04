/**
 * Config WRITE routes — save, create, delete, and the frontend-only patch.
 *
 * Extracted from `user-config.ts` alongside the read group. Four routes
 * share this module because they share one property the read routes do
 * not: each mutates a tenant's config documents, and the save route
 * additionally hot-swaps the local inference slots when the write
 * changes a model alias. Keeping the effectful arms together means the
 * read path stays side-effect free.
 *
 * `POST /user/config/:user_id/:config_id` auto-creates a tenant and an
 * admin role when the user has none — that provisioning branch is the
 * reason the module imports `accounts` (PostgreSQL) as well as the
 * Weaviate ports, and it is deliberately kept here rather than in a
 * bootstrap helper so a read never reaches it.
 *
 * Chained factory: no return type annotation (see `guest-collections.ts`).
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../../app/base";
import type { ConfigPort, TenantPort } from "../route-deps";
import { defaultBackendConfig, defaultFrontendConfig } from "../../../domain/config/defaults";
import { STATUS_BY_CODE } from "../../http/errors";
import { accounts } from "../../../infrastructure/persistence/repositories/account-repository";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { readSlotAliases } from "../../../infrastructure/inference/runtime/runtime-state";
import { applyModelConfig } from "../../../infrastructure/inference/runtime/model-runtime";
import { logInfo } from "../../../shared/pipeline-logger";
import { firstTenantId } from "./tenant-scope";

export function createUserConfigWriteRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConfigPort,
  runtime: RuntimeState,
) {
  return (
    app
      // Save/update config
      .post(
        "/user/config/:user_id/:config_id",
        async ({ params, body, set }) => {
          try {
            const { user_id } = params;
            let { config_id } = params;
            const data = body;

            if (!config_id || config_id === "undefined" || config_id === "null") {
              config_id = `config-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            }

            logInfo(`\n💾 SAVING CONFIG: ${config_id} FOR USER: ${user_id}`);

            let userTenants = await weaviateService.getUserTenants(user_id);

            if (!userTenants || userTenants.length === 0) {
              const user = await accounts.findById(user_id);
              if (!user) {
                set.status = STATUS_BY_CODE.not_found;
                return {
                  success: false,
                  error: "User not found",
                  config: null,
                  frontend_config: null,
                  warnings: [],
                };
              }
              const tenantId =
                user.tenantId || `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
              if (!user.tenantId) {
                await accounts.update(user_id, { tenantId });
              }
              await weaviateService.createTenant(
                tenantId,
                user.name || user.email.split("@")[0] || user.email,
                user.id,
              );
              const adminRoleId = `role-admin-${tenantId}`;
              await weaviateService.createRole(adminRoleId, tenantId, "admin", [
                "read_collections",
                "write_collections",
                "delete_collections",
                "manage_users",
                "manage_roles",
              ]);
              await weaviateService.assignUserToTenant(user.id, tenantId, adminRoleId);
              userTenants = await weaviateService.getUserTenants(user_id);
            }

            const tenantId = firstTenantId(userTenants);
            if (tenantId === null) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                error: "User has no tenants",
                config: null,
                frontend_config: null,
                warnings: [],
              };
            }

            // Extract BackendConfig and FrontendConfig from request body
            // The frontend sends { name, config: BackendConfig, frontend_config: FrontendConfig, default: bool }
            const backendData = data?.config || data;
            const frontendData = data?.frontend_config;
            const configName = data?.name || backendData?.name || "Configuration";
            const isDefault = data?.default ?? false;

            // Ensure at most one config is the default for this tenant.
            // Before writing, clear the is_default flag on all other configs.
            if (isDefault) {
              await weaviateService.clearDefaultConfigs(tenantId, config_id);
            }

            await weaviateService.saveTenantConfig({
              id: config_id,
              tenant_id: tenantId,
              user_id: user_id,
              name: configName,
              is_default: isDefault,
              backend: backendData,
              frontend: frontendData,
            });

            // ── Auto-apply local model config ─────────────────────────────────────
            // When the user saves Settings while in local mode, immediately hot-swap
            // any slots whose model changed — only changed slots are restarted.
            if (runtime.processingMode === "local") {
              // Sync the slots first so applyModelConfig can correctly detect unchanged slots
              runtime.syncFromSettings(backendData?.settings);
              const aliases = readSlotAliases(backendData?.settings);
              const flash = aliases.base || undefined;
              const brain = aliases.complex || undefined;
              const ocr = aliases.ocr || undefined;
              if (flash || brain || ocr) {
                applyModelConfig(runtime, { flash, brain, ocr })
                  .then((swaps) => {
                    const changed = swaps.filter((r) => r.spawned).map((r) => r.slot);
                    if (changed.length > 0)
                      logInfo(`🔄  Config save triggered model swap: [${changed.join(", ")}]`);
                  })
                  .catch((e) => console.warn("⚠️  applyModelConfig after config save failed:", e));
              }
            }

            // Return the saved config
            const saved = await weaviateService.getTenantConfig(config_id);
            const backend = saved?.backend || defaultBackendConfig(config_id);
            const frontend = saved?.frontend || defaultFrontendConfig();

            return {
              success: true,
              error: "",
              config: backend,
              frontend_config: frontend,
              warnings: [],
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to save config";
            console.error("❌ Error saving config:", message);
            set.status = STATUS_BY_CODE.internal;
            return {
              success: false,
              error: message,
              config: null,
              frontend_config: null,
              warnings: [],
            };
          }
        },
        {
          body: t.Optional(
            t.Object({
              name: t.Optional(t.String()),
              config: t.Optional(t.Any()),
              frontend_config: t.Optional(t.Any()),
              default: t.Optional(t.Boolean()),
            }),
          ),
        },
      )

      // Create new config
      .post("/user/config/:user_id/new", async ({ params, set }) => {
        try {
          const { user_id } = params;
          const newConfigId = `config-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
          logInfo(`\n✨ CREATING NEW CONFIG: ${newConfigId} FOR USER: ${user_id}`);

          const userTenants = await weaviateService.getUserTenants(user_id);
          const tenantId = firstTenantId(userTenants);
          if (tenantId === null) {
            set.status = STATUS_BY_CODE.invalid_input;
            return {
              success: false,
              error: "User has no tenants",
              config: null,
              frontend_config: null,
              warnings: [],
            };
          }

          await weaviateService.saveTenantConfig({
            id: newConfigId,
            tenant_id: tenantId,
            user_id: user_id,
            name: "New Config",
            is_default: false,
          });

          const saved = await weaviateService.getTenantConfig(newConfigId);
          const backend = saved?.backend || defaultBackendConfig(newConfigId);
          const frontend = saved?.frontend || defaultFrontendConfig();

          return {
            success: true,
            error: "",
            config: backend,
            frontend_config: frontend,
            warnings: [],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to create config";
          console.error("❌ Error creating config:", message);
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

      // Delete config
      .delete("/user/config/:user_id/:config_id", async ({ params, set }) => {
        try {
          const { user_id, config_id } = params;
          logInfo(`\n🗑️  DELETING CONFIG: ${config_id} FOR USER: ${user_id}`);

          await weaviateService.deleteTenantConfig(config_id);
          return { success: true, error: "", warnings: [] };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to delete config";
          console.error("❌ Error deleting config:", message);
          set.status = STATUS_BY_CODE.internal;
          return { success: false, error: message, warnings: [message] };
        }
      })

      // Update frontend config only (save_trees_to_weaviate, timeouts, etc.)
      // Mirrors: remote/elysia/elysia/api/routes/user_config.py update_frontend_config
      .patch(
        "/user/config/frontend_config/:user_id",
        async ({ params, body, set }) => {
          try {
            const { user_id } = params;

            const userTenants = await weaviateService.getUserTenants(user_id);
            const tenantId = firstTenantId(userTenants);
            if (tenantId === null) {
              set.status = STATUS_BY_CODE.invalid_input;
              return { error: "User has no tenants" };
            }
            const configs = await weaviateService.getTenantConfigs(tenantId);
            const defaultMeta =
              configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];

            if (!defaultMeta?.uuid) {
              set.status = STATUS_BY_CODE.not_found;
              return { error: "No config found for user" };
            }

            await weaviateService.saveTenantConfig({
              id: defaultMeta.uuid,
              tenant_id: tenantId,
              user_id,
              frontend: body,
            });

            return { error: "" };
          } catch (error) {
            const message =
              error instanceof Error ? error.message : "Failed to update frontend config";
            set.status = STATUS_BY_CODE.internal;
            return { error: message };
          }
        },
        {
          body: t.Object({
            save_trees_to_weaviate: t.Optional(t.Boolean()),
            save_configs_to_weaviate: t.Optional(t.Boolean()),
            tree_timeout: t.Optional(t.Number()),
            client_timeout: t.Optional(t.Number()),
            save_location_weaviate_is_local: t.Optional(t.Boolean()),
            save_location_weaviate_is_custom: t.Optional(t.Boolean()),
            save_location_wcd_url: t.Optional(t.String()),
            save_location_wcd_api_key: t.Optional(t.String()),
            save_location_local_weaviate_port: t.Optional(t.Number()),
            save_location_local_weaviate_grpc_port: t.Optional(t.Number()),
            save_location_custom_http_host: t.Optional(t.String()),
            save_location_custom_http_port: t.Optional(t.Number()),
            save_location_custom_http_secure: t.Optional(t.Boolean()),
            save_location_custom_grpc_host: t.Optional(t.String()),
            save_location_custom_grpc_port: t.Optional(t.Number()),
            save_location_custom_grpc_secure: t.Optional(t.Boolean()),
          }),
        },
      )
  );
}
