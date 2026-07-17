/**
 * Bootstrap routes: what a client calls before it knows anything.
 *
 * `/init/user/:user_id` resolves (and heals) the caller's tenant and config;
 * `/init/tree/:user_id/:conversation_id` hands back the graph the first turn
 * will draw. Both are addressed by a path `user_id` that may be a device
 * fingerprint, so neither can assume an account exists — the PostgreSQL row is
 * the authority when there is one, the showcase tenant when there is not.
 */
import { t } from "elysia";
import type { DecoratedApp } from "../../app/base";
import type { ClientPort, ConfigPort, TenantPort } from "./route-deps";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  checkSettings,
} from "../../domain/config/defaults";
import { STATUS_BY_CODE } from "../http/errors";
import { redactBackendConfig, redactFrontendConfig } from "./config-redaction";
import { detectLocale } from "../../domain/locales";
import { extractToken, verifyToken } from "../middleware/tenancy";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import {
  canonicalTurnPreset,
  presetLookupFor,
  resolveTurnPreset,
} from "../../application/presets/preset-resolver";
import type { PresetViewer } from "../../application/presets/preset-auth";
import { logInfo, logWarn, logError } from "../../shared/pipeline-logger";

// No return annotation: Elysia's `Routes`/`Metadata` parameters are invariant, so
// a chained `.post().post()` value is not assignable back to the un-chained
// `DecoratedApp`. Letting inference carry the chained type is also what keeps
// the route literals alive for `MergedRoutes` (Eden's client type).
export function createInitRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConfigPort & ClientPort,
) {
  return (
    app
      .post("/init/user/:user_id", async ({ params, set }) => {
        try {
          const { user_id } = params;

          logInfo(`\n🔧 INITIALIZING USER: ${user_id}`);

          // Check if user exists in PostgreSQL
          const user = await accounts.findById(user_id);

          if (user) {
            logInfo(`✅ User found in PostgreSQL: ${user.email}`);

            // Real authenticated user - get their tenants from Weaviate
            let userTenants = await weaviateService.getUserTenants(user_id);
            let primaryTenant = userTenants?.[0];

            // If user has no tenant, create one
            if (!primaryTenant) {
              logWarn(`⚠️  User has no tenant, creating one...`);

              let tenantId = user.tenantId;

              if (!tenantId) {
                tenantId = `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                await accounts.update(user_id, { tenantId: tenantId });
                logInfo(`✅ Updated PostgreSQL user with tenantId: ${tenantId}`);
              }

              const tenantName = user.name || user.email.split("@")[0] || user.email;
              await weaviateService.createTenant(tenantId, tenantName, user.id);
              logInfo(`✅ Created tenant in Weaviate: ${tenantId}`);

              const adminRoleId = `role-admin-${tenantId}`;
              await weaviateService.createRole(adminRoleId, tenantId, "admin", [
                "read_collections",
                "write_collections",
                "delete_collections",
                "manage_users",
                "manage_roles",
              ]);

              await weaviateService.assignUserToTenant(user.id, tenantId, adminRoleId);

              // Create default config
              const defaultConfigId = `config-${tenantId}-default`;
              await weaviateService.saveTenantConfig({
                id: defaultConfigId,
                tenant_id: tenantId,
                user_id: user_id,
                name: "Default Config",
                is_default: true,
              });
              logInfo(`✅ Created default config: ${defaultConfigId}`);

              userTenants = await weaviateService.getUserTenants(user_id);
              primaryTenant = userTenants?.[0];
            }

            if (primaryTenant) {
              logInfo(`✅ User initialized with tenant: ${primaryTenant.tenant_id}`);

              // Load the user's default config
              const tenantId = primaryTenant.tenant_id;
              const configs = await weaviateService.getTenantConfigs(tenantId);
              const defaultConfigMeta =
                configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];

              let backendCfg = defaultBackendConfig(
                defaultConfigMeta?.uuid || `config-${tenantId}-default`,
              );
              let frontendCfg = defaultFrontendConfig();

              if (defaultConfigMeta?.uuid) {
                const loaded = await weaviateService.getTenantConfig(defaultConfigMeta.uuid);
                if (loaded) {
                  backendCfg = loaded.backend;
                  frontendCfg = loaded.frontend;
                }
              }

              return {
                success: true,
                error: "",
                user_exists: true,
                user_id: user.id,
                tenant_id: tenantId,
                config: redactBackendConfig(backendCfg),
                frontend_config: redactFrontendConfig(frontendCfg),
                correct_settings: checkSettings(backendCfg.settings),
              };
            }
          }

          // Guest mode or user not found
          const guestConfig = defaultBackendConfig(`guest-config-${user_id}`);
          const guestFrontend = defaultFrontendConfig();
          return {
            success: true,
            error: "",
            user_exists: false,
            config: redactBackendConfig(guestConfig),
            frontend_config: redactFrontendConfig(guestFrontend),
            correct_settings: checkSettings(guestConfig.settings),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Initialization failed";
          logError("[INIT] User initialization error:", message);
          set.status = STATUS_BY_CODE.internal;
          return {
            success: false,
            error: message,
            user_exists: false,
            config: null,
            frontend_config: null,
            correct_settings: {
              base_model: false,
              base_provider: false,
              complex_model: false,
              complex_provider: false,
              wcd_url: false,
              wcd_api_key: false,
            },
          };
        }
      })

      /**
       * Initialize a conversation tree for a user
       * This is called when starting a new conversation or loading an existing one
       */
      .post(
        "/init/tree/:user_id/:conversation_id",
        async ({ params, body, headers, set }) => {
          try {
            const { user_id, conversation_id } = params;
            const requestData = body;

            logInfo(`\n🌳 INITIALIZING GRAPH FOR CONVERSATION: ${conversation_id}`);
            logInfo(`   User: ${user_id}`);
            logInfo(`   Low memory: ${requestData?.low_memory || false}`);

            // Get user's tenant to verify access
            const userTenants = await weaviateService.getUserTenants(user_id);
            let tenantId: string | null = userTenants?.[0]?.tenant_id ?? null;

            // Fallback: if Weaviate has no tenant for this user, check PostgreSQL
            // (handles fresh deployments, migrated users, or Weaviate data loss)
            if (!tenantId) {
              logWarn(`⚠️  getUserTenants empty for ${user_id}, falling back to PostgreSQL`);
              const pgUser = await accounts.findById(user_id);
              if (pgUser?.tenantId) {
                tenantId = pgUser.tenantId;
                logInfo(`[init/tree] Resolved tenantId from PostgreSQL: ${tenantId}`);
              }
            }

            if (!tenantId) {
              // Guest (device fingerprint): no UserTenantRole and no Postgres user. The
              // tree itself is tenant-independent, so let guests create conversations
              // against the showcase tenant instead of refusing outright.
              tenantId = await weaviateService.getShowcaseTenantId();
              if (tenantId)
                logInfo(`[init/tree] Guest session — using showcase tenant: ${tenantId}`);
            }

            if (!tenantId) {
              logWarn(`⚠️  User has no tenants: ${user_id}`);
              set.status = STATUS_BY_CODE.unauthorized;
              return {
                conversation_id: conversation_id,
                error: "User has no associated tenants",
                graph: null,
              };
            }
            logInfo(`✅ User authenticated with tenant: ${tenantId}`);

            // ── Graph/preset initialization ────────────────────────────────────────
            // The nested base_tree this route used to hand back is gone: the flow view
            // speaks the same `graph` + `edge` protocol as a live turn. The graph here
            // is the caller's active preset, resolved exactly the way a turn resolves
            // it — authorized against the verified session, loaded under this tenant,
            // re-validated — so init can never hand back a tree the next turn would
            // refuse to draw. Without a usable selection it is the canonical catalog
            // (root, every registered tool, each retrieval tool's answer leaf), built
            // through the caller's locale so a node name is never hardcoded English.
            const locale = detectLocale(headers["accept-language"]);
            const requestedPresetId =
              typeof requestData?.preset_id === "string" ? requestData.preset_id : null;

            // Identity comes from the verified token, never from the path `user_id`: a
            // device fingerprint simply has no PostgreSQL row and stays a guest.
            let viewer: PresetViewer | null = null;
            try {
              const token = extractToken(headers.authorization);
              const payload = token ? await verifyToken(token) : null;
              if (payload?.userId) {
                const actor = await accounts.findByIdentity(payload.userId);
                if (actor) {
                  viewer = {
                    userId: actor.id,
                    role: actor.role,
                    status: actor.status,
                    tenantId: tenantId ?? actor.tenantId,
                  };
                }
              }
            } catch {
              viewer = null;
            }

            let preset;
            try {
              preset = await resolveTurnPreset({
                presets: presetLookupFor(weaviateService),
                request: { requestedPresetId, viewer, tenantId, locale },
              });
            } catch (presetErr) {
              logWarn("[init/tree] preset resolution failed:", (presetErr as Error).message);
              preset = canonicalTurnPreset(locale);
            }

            logInfo(
              `✅ Graph initialized for conversation (${Object.keys(preset.graph.nodes).length} nodes, preset: ${preset.presetId}${preset.fallback ? `, fallback: ${preset.fallback}` : ""})`,
            );

            return {
              conversation_id: conversation_id,
              graph: preset.graph,
              preset_id: preset.presetId,
              preset_name: preset.name,
              fallback_reason: preset.fallback ?? "",
              error: "",
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to initialize tree";
            logError("❌ Error initializing tree:", message);
            set.status = STATUS_BY_CODE.internal;
            return {
              conversation_id: params.conversation_id,
              error: message,
              graph: null,
            };
          }
        },
        {
          body: t.Object({
            low_memory: t.Optional(t.Boolean()),
            preset_id: t.Optional(t.String()),
          }),
        },
      )
  );
}
