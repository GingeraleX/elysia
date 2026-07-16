/**
 * The processing mode a tenant runs in.
 *
 * Cloud vs local used to be one machine-global toggle: `POST /toggle-mode`
 * flipped `RuntimeState.processingMode` for everyone, and the chat turn fell
 * back to that single value. The mode is now per tenant — anyone approved may
 * switch their own tenancy between cloud and the shared local stack without
 * touching another's, and an OWNER may name a tenant to inspect it.
 *
 * The home is the one the config already keeps: `Settings.PROCESSING_MODE` in
 * the tenant's default config row. No second store and no migration — the chat
 * turn reads the same field, so a switch here is the mode the next turn runs in.
 * The GPU stack itself stays deployment-wide (one machine, one stack); a tenant
 * choosing "local" routes its turns to that shared stack, it does not retune it.
 */
import type { ConfigPort } from "../../presentation/routes/route-deps";
import { isProcessingMode, type ProcessingMode } from "../../domain/inference/model-catalog/modes";

/** The config a tenant's mode lives in: its default, or the first when none is marked. */
function activeConfig(configs: { uuid?: string; is_default?: boolean }[]) {
  return configs.find((c) => c.is_default) ?? configs[0];
}

/**
 * The tenant's stored mode, or the deployment default when it has none yet.
 * Read through the tenant-scoped accessor so a foreign row is never returned.
 */
export async function readTenantMode(
  config: ConfigPort,
  tenantId: string,
  fallback: ProcessingMode,
): Promise<ProcessingMode> {
  const target = activeConfig(await config.getTenantConfigs(tenantId));
  if (!target?.uuid) return fallback;
  const loaded = await config.getTenantConfigFor(tenantId, target.uuid);
  const mode = loaded?.backend?.settings?.PROCESSING_MODE;
  return isProcessingMode(mode) ? mode : fallback;
}

/**
 * Persist the tenant's mode into its active config, preserving every other
 * setting and the config's default flag. A tenant with no config yet gets a
 * default seeded from the deployment defaults carrying the chosen mode.
 */
export async function writeTenantMode(
  config: ConfigPort,
  tenantId: string,
  userId: string,
  mode: ProcessingMode,
): Promise<ProcessingMode> {
  const target = activeConfig(await config.getTenantConfigs(tenantId));
  if (target?.uuid) {
    await config.saveTenantConfig({
      id: target.uuid,
      tenant_id: tenantId,
      user_id: userId,
      is_default: target.is_default ?? false,
      settings: { PROCESSING_MODE: mode },
    });
  } else {
    await config.saveTenantConfig({
      id: `config-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      tenant_id: tenantId,
      user_id: userId,
      name: "Default",
      is_default: true,
      settings: { PROCESSING_MODE: mode },
    });
  }
  return mode;
}
