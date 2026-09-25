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
 * admin role when the caller has none — that provisioning branch is the
 * reason the module imports `accounts` (PostgreSQL) as well as the
 * Weaviate ports, and it is deliberately kept here rather than in a
 * bootstrap helper so a read never reaches it. Every route resolves the
 * caller first: the `:user_id` in the path is a claim, and the tenant, the
 * provisioning and the config id are all checked against the credential.
 *
 * Chained factory: no return type annotation (see `guest-collections.ts`).
 */
import { t } from "elysia";
import { TIMEOUT_BOUNDS } from "@enviria/contracts";
import type { DecoratedApp } from "../../../app/base";
import type { ConfigPort, TenantPort } from "../route-deps";
import { defaultBackendConfig, defaultFrontendConfig } from "../../../domain/config/defaults";
import { STATUS_BY_CODE } from "../../http/errors";
import { denialResponse } from "../../http/denial";
import {
  resolveCallerScope,
  scopeDepsFor,
  type ScopeDeps,
} from "../../../application/tenancy/caller-scope";
import { accounts } from "../../../infrastructure/persistence/repositories/account-repository";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { readSlotAliases } from "../../../infrastructure/inference/runtime/runtime-state";
import { applyModelConfig } from "../../../infrastructure/inference/runtime/model-runtime";
import { logInfo, logWarn, logError } from "../../../shared/pipeline-logger";
import { firstTenantId } from "./tenant-scope";
import { localEndpointReport } from "./local-endpoint-report";
import { redactBackendConfig, redactFrontendConfig } from "../config-redaction";
import {
  assertErpConfigDeletable,
  assertNoErpOverride,
  genericConfigDefault,
} from "../../../application/erp/generic-config-guard";
import { isAppError } from "../../../domain/errors";

export function createUserConfigWriteRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConfigPort,
  runtime: RuntimeState,
  scope: ScopeDeps = scopeDepsFor(weaviateService),
) {
  return (
    app
      // Save/update config
      //
      // The tenant comes from the credential, never from the `:user_id` in the
      // path. Naming a user used to be enough to rewrite their configuration —
      // and, when they had no tenant, to create one and grant it an admin role.
      .post(
        "/user/config/:user_id/:config_id",
        async ({ params, body, headers, set }) => {
          try {
            let { config_id } = params;
            const data = body;

            const scoped = await resolveCallerScope(
              {
                authorization: headers.authorization,
                claimedUserId: params.user_id,
                action: "write",
              },
              scope,
            );
            if (!scoped.ok) return denialResponse(scoped.denial);
            const { userId, guest } = scoped.scope;
            assertNoErpOverride(data);

            if (!config_id || config_id === "undefined" || config_id === "null") {
              config_id = `config-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            }

            logInfo(`\n💾 SAVING CONFIG: ${config_id} FOR USER: ${userId}`);

            // A guest writes inside the showcase tenant, keyed by the fingerprint
            // they named; there is no account to provision for. An account with no
            // tenant gets one below, and it is always the caller's own.
            let tenantId = scoped.scope.tenantId;
            if (!guest) {
              tenantId = firstTenantId(await weaviateService.getUserTenants(userId));

              if (tenantId === null) {
                const user = await accounts.findById(userId);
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
                const provisioned =
                  user.tenantId ||
                  `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                if (!user.tenantId) {
                  await accounts.update(userId, { tenantId: provisioned });
                }
                await weaviateService.createTenant(
                  provisioned,
                  user.name || user.email.split("@")[0] || user.email,
                  user.id,
                );
                const adminRoleId = `role-admin-${provisioned}`;
                await weaviateService.createRole(adminRoleId, provisioned, "admin", [
                  "read_collections",
                  "write_collections",
                  "delete_collections",
                  "manage_users",
                  "manage_roles",
                ]);
                await weaviateService.assignUserToTenant(user.id, provisioned, adminRoleId);
                tenantId = provisioned;
              }
            }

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

            // The config id is a claim too. `saveTenantConfig` replaces whichever
            // row holds it — read unscoped, deleted, re-created under this tenant —
            // so an id belonging to somebody else would destroy their config. It
            // has to be already ours, or genuinely new.
            const owned = await weaviateService.getTenantConfigFor(tenantId, config_id);
            if (!owned && (await weaviateService.getTenantConfig(config_id))) {
              set.status = STATUS_BY_CODE.not_found;
              return {
                success: false,
                error: "Config not found",
                config: null,
                frontend_config: null,
                warnings: ["Config not found"],
              };
            }

            // Extract BackendConfig and FrontendConfig from request body
            // The frontend sends { name, config: BackendConfig, frontend_config: FrontendConfig, default: bool }
            const backendData = data?.config || data;
            const frontendData = data?.frontend_config;
            const configName = data?.name || backendData?.name || "Configuration";
            const isDefault = await genericConfigDefault(
              weaviateService,
              tenantId,
              config_id,
              data?.default,
              owned?.backend.settings,
            );

            // Ensure at most one config is the default for this tenant.
            // Before writing, clear the is_default flag on all other configs.
            if (isDefault) {
              await weaviateService.clearDefaultConfigs(tenantId, config_id);
            }

            await weaviateService.saveTenantConfig({
              id: config_id,
              tenant_id: tenantId,
              user_id: userId,
              name: configName,
              is_default: isDefault,
              backend: backendData,
              frontend: frontendData,
            });

            // ── Auto-apply local model config ─────────────────────────────────────
            // When the user saves Settings while in local mode, immediately hot-swap
            // any slots whose model changed — only changed slots are restarted.
            // Skipped when an OWNER is saving another tenant's config: the slots are
            // process-wide, so inspecting/editing a foreign tenant must not retune or
            // restart the stack the caller's own workspace is running on.
            if (runtime.processingMode === "local" && !scoped.scope.actingForOther) {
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
                  .catch((e) => logWarn("⚠️  applyModelConfig after config save failed:", e));
              }
            }

            // Return the saved config
            const saved = await weaviateService.getTenantConfigFor(tenantId, config_id);
            const backend = saved?.backend || defaultBackendConfig(config_id);
            const frontend = saved?.frontend || defaultFrontendConfig();

            return {
              success: true,
              error: "",
              config: redactBackendConfig(backend),
              frontend_config: redactFrontendConfig(frontend),
              local_endpoint: localEndpointReport(backend.settings),
              warnings: [],
            };
          } catch (error) {
            if (isAppError(error) && error.code === "forbidden")
              return denialResponse("forbidden", error.message);
            const message = "Failed to save config";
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
      .post("/user/config/:user_id/new", async ({ params, headers, set }) => {
        try {
          const scoped = await resolveCallerScope(
            {
              authorization: headers.authorization,
              claimedUserId: params.user_id,
              action: "write",
            },
            scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const { userId } = scoped.scope;

          const newConfigId = `config-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
          logInfo(`\n✨ CREATING NEW CONFIG: ${newConfigId} FOR USER: ${userId}`);

          const tenantId = firstTenantId(await weaviateService.getUserTenants(userId));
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
            user_id: userId,
            name: "New Config",
            is_default: false,
          });

          const saved = await weaviateService.getTenantConfigFor(tenantId, newConfigId);
          const backend = saved?.backend || defaultBackendConfig(newConfigId);
          const frontend = saved?.frontend || defaultFrontendConfig();

          return {
            success: true,
            error: "",
            config: redactBackendConfig(backend),
            frontend_config: redactFrontendConfig(frontend),
            local_endpoint: localEndpointReport(backend.settings),
            warnings: [],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to create config";
          logError("❌ Error creating config:", message);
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
      //
      // The tenant is part of the question, as on the read path: a config id on
      // its own used to be enough to destroy any tenant's configuration.
      .delete("/user/config/:user_id/:config_id", async ({ params, headers, set }) => {
        try {
          const { config_id } = params;
          const scoped = await resolveCallerScope(
            {
              authorization: headers.authorization,
              claimedUserId: params.user_id,
              action: "write",
            },
            scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);

          const tenantId = scoped.scope.tenantId;
          if (!tenantId) return denialResponse("forbidden", "Caller has no tenant");

          logInfo(`\n🗑️  DELETING CONFIG: ${config_id} FOR TENANT: ${tenantId}`);

          const owned = await weaviateService.getTenantConfigFor(tenantId, config_id);
          if (!owned) {
            set.status = STATUS_BY_CODE.not_found;
            return { success: false, error: "Config not found", warnings: ["Config not found"] };
          }

          assertErpConfigDeletable(owned.backend.settings);
          await weaviateService.deleteTenantConfig(config_id);
          return { success: true, error: "", warnings: [] };
        } catch (error) {
          if (isAppError(error) && error.code === "forbidden")
            return denialResponse("forbidden", error.message);
          const message = "Failed to delete config";
          set.status = STATUS_BY_CODE.internal;
          return { success: false, error: message, warnings: [message] };
        }
      })

      // Update frontend config only (save_trees_to_weaviate, timeouts, etc.)
      // Mirrors: remote/elysia/elysia/api/routes/user_config.py update_frontend_config
      //
      // The tenant comes from the credential, never from the `:user_id` in the
      // path — the rule the read path beside this one already applies. Naming a
      // user used to be enough to rewrite their configuration.
      .patch(
        "/user/config/frontend_config/:user_id",
        async ({ params, body, headers, set }) => {
          try {
            const scoped = await resolveCallerScope(
              {
                authorization: headers.authorization,
                claimedUserId: params.user_id,
                action: "write",
              },
              scope,
            );
            if (!scoped.ok) return denialResponse(scoped.denial);

            const tenantId = scoped.scope.tenantId;
            if (!tenantId) return denialResponse("forbidden", "Caller has no tenant");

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
              user_id: scoped.scope.userId,
              is_default: defaultMeta.is_default ?? false,
              frontend: body,
            });

            return { error: "" };
          } catch {
            const message = "Failed to update frontend config";
            set.status = STATUS_BY_CODE.internal;
            return { error: message };
          }
        },
        {
          body: t.Object({
            save_trees_to_weaviate: t.Optional(t.Boolean()),
            save_configs_to_weaviate: t.Optional(t.Boolean()),
            tree_timeout: t.Optional(t.Number(TIMEOUT_BOUNDS.tree_timeout)),
            client_timeout: t.Optional(t.Number(TIMEOUT_BOUNDS.client_timeout)),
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
