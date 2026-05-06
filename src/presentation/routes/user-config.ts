/**
 * Tenant configuration routes — the settings screen and the guest showcase.
 *
 * Every route here is addressed by `user_id` and resolves the tenant through
 * `getUserTenants`, which is why this group is mounted on the decorated base:
 * it needs the data layer both from context and as an argument.
 *
 * `/guest/collections` lives here rather than with the collections group
 * because it answers the same question the config routes do — "what may this
 * caller see before a tenant is known" — and shares the list mapper with the
 * tenant view so both render identical payloads.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import type { ConfigPort, TenantPort } from "./route-deps";
import { defaultBackendConfig, defaultFrontendConfig } from "../../domain/config/defaults";
import { STATUS_BY_CODE } from "../http/errors";
import { detectLocale, getMessages } from "../../domain/locales";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import {
  buildModelsResponse,
  CLOUD_EMBED_MODELS,
  LOCAL_EMBED_MODELS,
} from "../../domain/inference/model-registry";
import type { RuntimeState } from "../../infrastructure/inference/runtime/runtime-state";
import { readSlotAliases } from "../../infrastructure/inference/runtime/runtime-state";
import { applyModelConfig } from "../../infrastructure/inference/runtime/model-runtime";
import { logInfo } from "../../shared/pipeline-logger";

/**
 * The caller's first tenant id, or null when they belong to none.
 *
 * Every config route needs exactly this: the tenant is a property of the
 * membership list, and `userTenants[0].tenant_id` is `string | undefined` under
 * noUncheckedIndexedAccess even right after a length check. Returning null lets
 * each route keep its own refusal shape.
 */
function firstTenantId(
  userTenants: ReadonlyArray<{ tenant_id?: string }> | undefined,
): string | null {
  const [first] = userTenants ?? [];
  return first?.tenant_id ?? null;
}

/** A stored Collection row as returned by WeaviateService.getTenantCollections. */
interface CollectionListRow {
  uuid?: string;
  name?: string;
  weaviate_collection_name?: string;
  record_count?: number;
  status?: string;
  embedder_model?: string;
  embedder_provider?: string;
  metadata_json?: string;
  created_at?: string;
  [key: string]: unknown;
}

/**
 * Shared by `/collections/:user_id/list` and `/guest/collections` so both the
 * signed-in tenant view and the guest showcase render identical payloads.
 */
function formatCollectionList(collections: CollectionListRow[]): Record<string, unknown>[] {
  return collections.map((col) => {
    let embedModel = col.embedder_model || "";
    const embedProvider = col.embedder_provider || "";
    // Fallback: extract from metadata_json if the direct field is empty
    if (!embedModel && col.metadata_json) {
      try {
        const meta = JSON.parse(col.metadata_json);
        if (meta.embedder_model) embedModel = meta.embedder_model;
      } catch {
        /* ignore parse errors */
      }
    }
    return {
      id: col.uuid,
      name: col.name,
      display_name: col.name,
      weaviate_collection_name: col.weaviate_collection_name,
      total: col.record_count ?? 0,
      record_count: col.record_count,
      status: col.status,
      processed: col.status === "analyzed",
      embedder_provider: embedProvider,
      embedder_model: embedModel,
      metadata_json: col.metadata_json || null,
      created_at: col.created_at,
    };
  });
}

// Chained factories cannot declare `DecoratedApp` as their return type: Elysia's
// `Routes`/`Metadata` generics are invariant, so the chained value is not
// assignable back to the un-chained one. Inference keeps the route literals.
export function createUserConfigRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConfigPort,
  runtime: RuntimeState,
) {
  return (
    app
      // Guest showcase — the Data page has no tenant of its own, so guest mode
      // reads the collections of the demo/showcase tenant instead of an empty list.
      // Resolved via GUEST_TENANT_ID, or the tenant with the most collections.
      .get("/guest/collections", async ({ headers }) => {
        try {
          const locale = detectLocale(headers["accept-language"]);
          const msg = getMessages(locale);

          const showcaseTenantId = await weaviateService.getShowcaseTenantId();
          if (!showcaseTenantId) {
            console.warn("⚠️  Guest collections requested but no showcase tenant exists");
            return { success: true, collections: [], message: msg.auth.userHasNoTenants };
          }

          logInfo(`\n📋 FETCHING GUEST COLLECTIONS FROM TENANT: ${showcaseTenantId}`);
          const collections = await weaviateService.getTenantCollections(showcaseTenantId);
          logInfo(`✅ Found ${collections.length} guest collections`);

          return {
            success: true,
            collections: formatCollectionList(collections),
            tenant_id: showcaseTenantId,
            guest: true,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Error fetching guest collections";
          console.error("❌ Error fetching guest collections:", message);
          return { success: false, error: message, collections: [] };
        }
      })

      // Get available models (including embed model catalog)
      .get("/user/config/models", async () => {
        return {
          success: true,
          error: "",
          models: buildModelsResponse(),
          embed_models: {
            local: LOCAL_EMBED_MODELS.map((m) => ({
              value: m.value,
              label: m.label,
              dims: m.dims,
            })),
            cloud: CLOUD_EMBED_MODELS.map((m) => ({
              value: m.value,
              label: m.label,
              dims: m.dims,
              provider: m.provider,
            })),
          },
        };
      })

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
