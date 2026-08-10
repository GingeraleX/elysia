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
 *
 * Beside the mode, in the same row, sits `Settings.SHOW_MODE_SWITCH`: whether
 * the tenant's sidebar offers that switch at all. It is read here, with the
 * mode, because it is the same question — what the tenant's readers may do
 * with the mode — asked of the same record.
 */
import type { ConfigPort } from "../../presentation/routes/route-deps";
import { isProcessingMode, type ProcessingMode } from "../../domain/inference/model-catalog/modes";

/** The config a tenant's mode lives in: its default, or the first when none is marked. */
function activeConfig(configs: { uuid?: string; is_default?: boolean }[]) {
  return configs.find((c) => c.is_default) ?? configs[0];
}

/**
 * The tenant's processing mode, and whether its readers may switch it.
 *
 * Both live in the same config row and are read together: the mode says which
 * mode the tenant's turns run in, the flag says whether the sidebar offers the
 * switch that changes it. A tenant that never touched the flag is a tenant
 * whose sidebar shows the switch, so absence means shown.
 */
export interface TenantModeSettings {
  /** The mode the tenant's next turn runs in. */
  mode: ProcessingMode;
  /** Whether the tenant's sidebar may show the local/cloud switch. */
  showModeSwitch: boolean;
}

/**
 * The tenant's stored mode and switch flag, or the deployment defaults when it
 * has neither. Read through the tenant-scoped accessor so a foreign row is
 * never returned.
 */
export async function readTenantModeSettings(
  config: ConfigPort,
  tenantId: string,
  fallback: ProcessingMode,
): Promise<TenantModeSettings> {
  const target = activeConfig(await config.getTenantConfigs(tenantId));
  if (!target?.uuid) return { mode: fallback, showModeSwitch: true };
  const loaded = await config.getTenantConfigFor(tenantId, target.uuid);
  const settings = loaded?.backend?.settings;
  const mode = settings?.PROCESSING_MODE;
  return {
    mode: isProcessingMode(mode) ? mode : fallback,
    showModeSwitch: settings?.SHOW_MODE_SWITCH !== false,
  };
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
  return (await readTenantModeSettings(config, tenantId, fallback)).mode;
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
