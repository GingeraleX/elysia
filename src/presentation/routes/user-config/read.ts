/**
 * Config READ routes — the four GETs and one POST the settings screen uses to
 * render an existing tenant's configuration.
 *
 * Extracted from `user-config.ts` alongside the write group so the read
 * path has no import on the write path and vice versa; a change to the
 * save handler cannot break a listing.
 *
 * Every route resolves the caller first. The `:user_id` in the path is a claim,
 * not a lookup: three of these reads used to take their tenant from it, and the
 * single-config read took no tenant at all, so a config id on its own returned
 * another tenant's prompts and model settings to anybody who could reach the
 * port. The tenant now comes from the credential, and a config is read through
 * the tenant-scoped store method so a foreign config is never read at all —
 * the answer is the same "not found" a wrong id gives, which says nothing about
 * what else exists.
 *
 * `/user/config/:user_id/:config_id` and its `/load` alias are byte-for-byte
 * identical apart from the `warnings` array they populate on failure — the
 * alias is kept for old clients and will be retired in its own commit, not
 * folded into the split. It is served on GET and POST — upstream has both —
 * from one handler, so the two verbs cannot drift apart.
 *
 * Chained factory: no return type annotation (see `guest-collections.ts`).
 */
import type { DecoratedApp } from "../../../app/base";
import type { ConfigPort, TenantPort } from "../route-deps";
import { defaultBackendConfig, defaultFrontendConfig } from "../../../domain/config/defaults";
import type { BackendConfig, FrontendConfig } from "../../../domain/config/defaults";
import { STATUS_BY_CODE } from "../../http/errors";
import { denialResponse } from "../../http/denial";
import {
  resolveCallerScope,
  scopeDepsFor,
  type ScopeDeps,
} from "../../../application/tenancy/caller-scope";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { logInfo, logError } from "../../../shared/pipeline-logger";
import { localEndpointReport, type LocalEndpointReport } from "./local-endpoint-report";
import { redactBackendConfig, redactFrontendConfig } from "../config-redaction";

/** The body the load answers with, on either verb. */
interface LoadBody {
  success: boolean;
  error: string;
  config: BackendConfig | null;
  frontend_config: FrontendConfig | null;
  local_endpoint?: LocalEndpointReport;
  warnings: string[];
}

/** What the load reads from the request. */
interface LoadRequest {
  userId: string;
  configId: string;
  authorization?: string;
}

export function createUserConfigReadRoutes(
  app: DecoratedApp,
  weaviateService: TenantPort & ConfigPort,
  runtime: RuntimeState,
  scope: ScopeDeps = scopeDepsFor(weaviateService),
) {
  /**
   * Load one config by id — the body both verbs answer with.
   *
   * Upstream serves this path on GET and POST, and the POST is not a second
   * implementation but the same read: both verbs are handed this one
   * handler, so they cannot drift apart.
   *
   * The tenant is part of the question rather than a check afterwards. The
   * scope resolves who is calling — a verified token plus the PostgreSQL row,
   * never the `:user_id` in the path — and the config is then read through
   * the tenant-scoped store method, so a config belonging to another tenant
   * is never read at all. The answer is the same "not found" a wrong id
   * gives, which says nothing about what else exists.
   */
  const loadConfig = async (
    { userId, configId, authorization }: LoadRequest,
    set: { status?: number | string },
  ): Promise<LoadBody | Response> => {
    try {
      logInfo(`\n📖 LOADING CONFIG: ${configId} for user: ${userId}`);

      const scoped = await resolveCallerScope(
        { authorization, claimedUserId: userId, action: "read" },
        scope,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);

      const tenantId = scoped.scope.tenantId;
      if (!tenantId) return denialResponse("forbidden", "Caller has no tenant");

      const loaded = await weaviateService.getTenantConfigFor(tenantId, configId);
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

      if (!scoped.scope.actingForOther) runtime.syncFromSettings(loaded.backend?.settings);
      return {
        success: true,
        error: "",
        config: redactBackendConfig(loaded.backend),
        frontend_config: redactFrontendConfig(loaded.frontend),
        local_endpoint: localEndpointReport(loaded.backend?.settings),
        warnings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load config";
      logError("❌ Error loading config:", message);
      set.status = STATUS_BY_CODE.internal;
      return {
        success: false,
        error: message,
        config: null,
        frontend_config: null,
        warnings: [message],
      };
    }
  };

  return (
    app
      // Get user config list
      //
      // The tenant comes from the credential, never from the `:user_id` in the
      // path: naming a user used to be enough to enumerate their configurations.
      .get("/user/config/:user_id/list", async ({ params, headers, set }) => {
        try {
          const scoped = await resolveCallerScope(
            {
              authorization: headers.authorization,
              claimedUserId: params.user_id,
              action: "read",
            },
            scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const { userId, tenantId } = scoped.scope;
          logInfo(`\n📋 FETCHING CONFIGS FOR USER: ${userId}`);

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
          logError("❌ Error fetching configs:", message);
          set.status = STATUS_BY_CODE.internal;
          return { success: false, error: message, configs: [], warnings: [] };
        }
      })

      // Get current user config (default/active)
      //
      // A caller with no tenant gets the built-in defaults, never a config
      // belonging to somebody else.
      .get("/user/config/:user_id", async ({ params, headers, set }) => {
        try {
          const scoped = await resolveCallerScope(
            {
              authorization: headers.authorization,
              claimedUserId: params.user_id,
              action: "read",
            },
            scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);
          const { userId, tenantId } = scoped.scope;
          logInfo(`\n📖 FETCHING CURRENT CONFIG FOR USER: ${userId}`);

          if (tenantId === null) {
            const cfg = defaultBackendConfig(`guest-config-${userId}`);
            const fe = defaultFrontendConfig();
            return {
              error: "",
              config: redactBackendConfig(cfg),
              frontend_config: redactFrontendConfig(fe),
              local_endpoint: localEndpointReport(),
            };
          }

          const configs = await weaviateService.getTenantConfigs(tenantId);
          const defaultMeta =
            configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];

          if (defaultMeta?.uuid) {
            const loaded = await weaviateService.getTenantConfigFor(tenantId, defaultMeta.uuid);
            if (loaded) {
              if (!scoped.scope.actingForOther) runtime.syncFromSettings(loaded.backend?.settings);
              return {
                error: "",
                config: redactBackendConfig(loaded.backend),
                frontend_config: redactFrontendConfig(loaded.frontend),
                local_endpoint: localEndpointReport(loaded.backend?.settings),
              };
            }
          }

          const cfg = defaultBackendConfig(`config-${tenantId}-default`);
          const fe = defaultFrontendConfig();
          return {
            error: "",
            config: redactBackendConfig(cfg),
            frontend_config: redactFrontendConfig(fe),
            local_endpoint: localEndpointReport(),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to get config";
          logError("❌ Error fetching current config:", message);
          set.status = STATUS_BY_CODE.internal;
          return { error: message, config: null, frontend_config: null };
        }
      })

      // Get single config by ID
      //
      // A config lives in a class every tenant shares, so an id on its own is not
      // an address: the tenant the caller resolved to is part of the question.
      .get("/user/config/:user_id/:config_id", async ({ params, headers, set }) => {
        try {
          const scoped = await resolveCallerScope(
            {
              authorization: headers.authorization,
              claimedUserId: params.user_id,
              action: "read",
            },
            scope,
          );
          if (!scoped.ok) return denialResponse(scoped.denial);

          const tenantId = scoped.scope.tenantId;
          if (!tenantId) return denialResponse("forbidden", "Caller has no tenant");

          const { config_id } = params;
          logInfo(`\n📖 FETCHING CONFIG: ${config_id}`);

          const loaded = await weaviateService.getTenantConfigFor(tenantId, config_id);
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

          if (!scoped.scope.actingForOther) runtime.syncFromSettings(loaded.backend?.settings);
          return {
            success: true,
            error: "",
            config: redactBackendConfig(loaded.backend),
            frontend_config: redactFrontendConfig(loaded.frontend),
            local_endpoint: localEndpointReport(loaded.backend?.settings),
            warnings: [],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Failed to get config";
          logError("❌ Error fetching config:", message);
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

      // Load config endpoint — served on GET and POST.
      //
      // Upstream has both verbs and the POST is not a second implementation:
      // both are handed the same handler, so "POST loads what GET loads" is a
      // property of the code rather than a promise the two copies keep.
      .get("/user/config/:user_id/:config_id/load", ({ params, headers, set }) =>
        loadConfig(
          {
            userId: params.user_id,
            configId: params.config_id,
            authorization: headers.authorization,
          },
          set,
        ),
      )
      .post("/user/config/:user_id/:config_id/load", ({ params, headers, set }) =>
        loadConfig(
          {
            userId: params.user_id,
            configId: params.config_id,
            authorization: headers.authorization,
          },
          set,
        ),
      )
  );
}
