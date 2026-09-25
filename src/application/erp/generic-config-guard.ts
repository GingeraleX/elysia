import type { Settings } from "@enviria/contracts";
import { forbidden } from "../../domain/errors";
import type { ErpConfigPort } from "./erp-settings-service";

export function assertNoErpOverride(input: unknown): void {
  if (!input || typeof input !== "object") return;
  if ("ERP" in input) throw forbidden("ERP settings require the dedicated owner endpoint");
  for (const value of Object.values(input)) assertNoErpOverride(value);
}

export function assertErpConfigDeletable(settings: Settings): void {
  if (settings.ERP !== undefined)
    throw forbidden("Owner-managed ERP configuration cannot be deleted here");
}

export async function genericConfigDefault(
  port: Pick<ErpConfigPort, "getTenantConfigs" | "getTenantConfigFor">,
  tenantId: string,
  configId: string,
  requestedDefault: boolean | undefined,
  ownedSettings?: Settings,
): Promise<boolean> {
  const rows = await port.getTenantConfigs(tenantId);
  const current = rows.find((row) => row.uuid === configId);
  const nextDefault = requestedDefault ?? current?.is_default ?? false;
  if (requestedDefault === false && ownedSettings?.ERP !== undefined) {
    throw forbidden("Owner-managed ERP configuration cannot be switched here");
  }
  if (nextDefault) {
    const defaults = rows.filter((row) => row.is_default);
    const active = defaults.length ? defaults : rows.slice(0, 1);
    for (const row of active) {
      if (!row.uuid || row.uuid === configId) continue;
      const config = await port.getTenantConfigFor(tenantId, row.uuid);
      if (config?.backend.settings.ERP !== undefined) {
        throw forbidden("Owner-managed ERP configuration cannot be switched here");
      }
    }
  }
  return nextDefault;
}
