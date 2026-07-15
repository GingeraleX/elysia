/**
 * Who is this ingestion for? Two sources, in this order: Postgres has the
 * fast answer, Weaviate's UserTenantRole has the authoritative one and also
 * carries the settings the pipeline needs (models, API base, stack mode).
 *
 * The tenant id is not the user id. Storing Collection metadata under the user
 * id makes the collection invisible on the Data page, which is why an
 * unresolvable tenant aborts the run instead of falling back.
 */
import type { ConfigPort, TenantPort } from "../../routes/route-deps";
import type { ProcessingMode } from "../../../domain/inference/model-registry";
import { logInfo, plog, logWarn } from "../../../shared/pipeline-logger";
import { enterTenantLogContext } from "../../../shared/tenant-log-context";
import { accounts } from "../../../infrastructure/persistence/repositories/account-repository";

export type IngestTenant =
  | {
      ok: true;
      tenantId: string;
      settings?: Record<string, unknown>;
      googleApiKey: string;
    }
  | { ok: false; reason: "tenant" | "api_key" };

export async function resolveIngestTenant(opts: {
  weaviateService: TenantPort & ConfigPort;
  userId: string | undefined;
  mode: ProcessingMode;
}): Promise<IngestTenant> {
  const { weaviateService, userId: ingest_user_id, mode } = opts;
  let googleApiKey = process.env.GOOGLE_API_KEY ?? "";
  let resolvedTenantId: string | null = null;
  let tenantSettings: Record<string, unknown> | undefined;

  if (ingest_user_id) {
    // Step 1: Postgres is the fastest and most reliable source for tenantId
    try {
      const pgUser = await accounts.findById(ingest_user_id);
      if (pgUser?.tenantId) {
        resolvedTenantId = pgUser.tenantId;
        logInfo(`[WS process_collection] Resolved tenantId from Postgres: ${resolvedTenantId}`);
      }
    } catch (pgErr) {
      logWarn("[WS process_collection] Postgres tenantId lookup failed:", (pgErr as Error).message);
    }

    // Step 2: Weaviate UserTenantRole — load tenant settings for ALL modes so
    // LOCAL_OCR_MODEL, LOCAL_EMBED_MODEL, etc. from user settings are always respected.
    try {
      const tenants = await weaviateService.getUserTenants(ingest_user_id);
      const [weaviateTenant] = tenants;
      if (weaviateTenant) {
        const weaviateTenantId: string = weaviateTenant.tenant_id;
        resolvedTenantId = weaviateTenantId; // Weaviate value wins if available
        logInfo(`[WS process_collection] Resolved tenantId from Weaviate: ${resolvedTenantId}`);
        plog("TENANT_RESOLVED", { method: "weaviate", tenantId: resolvedTenantId });
        // Load tenant settings regardless of mode — local mode needs them too
        const configs = await weaviateService.getTenantConfigs(weaviateTenantId);
        const defaultCfg =
          configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
        if (defaultCfg?.uuid) {
          const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
          const settings = loaded?.backend?.settings as Record<string, unknown> | undefined;
          if (settings) {
            tenantSettings = settings;
            plog("SETTINGS_LOADED", {
              stackMode: settings.STACK_MODE,
              baseModel: settings.LOCAL_BASE_MODEL,
              complexModel: settings.LOCAL_COMPLEX_MODEL,
              ocrModel: settings.LOCAL_OCR_MODEL,
              embedModel: settings.LOCAL_EMBED_MODEL,
              apiBase: settings.LOCAL_MODEL_API_BASE,
              processingMode: settings.PROCESSING_MODE,
            });
            // Only extract Google API key in cloud mode
            if (mode === "cloud") {
              const apiKeys = (settings.API_KEYS as Record<string, string>) || {};
              if (apiKeys.gemini_api_key) {
                googleApiKey = apiKeys.gemini_api_key;
              }
            }
          }
        }
      }
    } catch (weaviateErr) {
      logWarn(
        "[WS process_collection] Weaviate getUserTenants failed:",
        (weaviateErr as Error).message,
      );
      // resolvedTenantId may already be set from Postgres above — that's fine
    }
  }

  if (!resolvedTenantId) {
    plog("PIPELINE_ABORT", { reason: "tenant_not_resolved", user_id: ingest_user_id }, "error");
    return { ok: false, reason: "tenant" };
  }
  if (mode === "cloud" && !googleApiKey) return { ok: false, reason: "api_key" };
  // The rest of the pipeline runs in this async chain; entering here filters its
  // lines at this tenant's level without threading the id through every stage.
  enterTenantLogContext(resolvedTenantId);
  return { ok: true, tenantId: resolvedTenantId, settings: tenantSettings, googleApiKey };
}

/**
 * The analysis path's settings lookup: same rows, no aborts. A failure here is
 * non-fatal — analysis falls back to the deployment defaults.
 */
export async function loadAnalysisSettings(
  weaviateService: TenantPort & ConfigPort,
  userId: string | undefined,
): Promise<Record<string, unknown> | undefined> {
  const analysis_user_id = userId;
  let analysisSettings: Record<string, unknown> | undefined;

  if (analysis_user_id) {
    try {
      const tenants = await weaviateService.getUserTenants(analysis_user_id);
      const [analysisTenant] = tenants;
      if (analysisTenant) {
        const configs = await weaviateService.getTenantConfigs(analysisTenant.tenant_id);
        const defaultCfg =
          configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
        if (defaultCfg?.uuid) {
          const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
          analysisSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
        }
      }
    } catch (settingsErr) {
      logWarn(
        "[WS process_collection] Analysis settings lookup failed (non-fatal):",
        (settingsErr as Error).message,
      );
    }
  }

  return analysisSettings;
}
