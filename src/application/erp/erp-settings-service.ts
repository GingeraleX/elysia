import { defaultErpSettings, type ErpConnection, type ErpSettings } from "@enviria/contracts";
import { createOdooClient } from "../../infrastructure/erp/odoo-reader";
import { validateErpEndpoint, validateErpHost } from "../../infrastructure/erp/endpoint";
import type { ErpReaderFactory } from "./erp-access";
import { invalidInput, notFound, unavailable } from "../../domain/errors";
import {
  isMaskedSecret,
  maskErpSecrets,
  restoreErpSecrets,
} from "../../domain/config/secret-fields";
import { mapErpApiKeys } from "../../domain/config/erp-secrets";
import { isAllowedErpModel } from "../../domain/erp/erp-policy";
import type { TenantConfigStore } from "../../infrastructure/weaviate/tenant-config";

export type ErpConfigPort = Pick<
  TenantConfigStore,
  "getTenantConfigs" | "getTenantConfigFor" | "saveTenantConfig"
>;

export interface ErpConnectionTest {
  success: boolean;
  userId?: number;
  companyIds?: number[];
  error?: string;
}

export function validateErpSettings(erp: ErpSettings): void {
  const ids = new Set<string>();
  for (const connection of erp.connections) {
    if (ids.has(connection.id)) throw invalidInput("Duplicate ERP connection identity");
    ids.add(connection.id);
    if (connection.endpoint && !validateErpEndpoint(connection.endpoint))
      throw invalidInput("Invalid ERP endpoint");
    if (
      connection.host &&
      (!validateErpHost(connection.host) || !validateErpEndpoint(`http://${connection.host}`))
    )
      throw invalidInput("Invalid ERP host");
    if (connection.models.some((model) => !isAllowedErpModel(model, connection.models)))
      throw invalidInput("ERP requires explicit business models");
    const credentials = new Set<string>();
    const users = new Set<string>();
    for (const credential of connection.credentials) {
      if (credentials.has(credential.id)) throw invalidInput("Duplicate ERP credential identity");
      credentials.add(credential.id);
      for (const userId of credential.userIds) {
        if (userId.trim() !== userId || !userId.trim() || users.has(userId))
          throw invalidInput("Each user must map to one ERP credential per connection");
        users.add(userId);
      }
      if (connection.enabled && !credential.apiKey.trim())
        throw invalidInput("Enabled ERP credentials require API keys");
      if (
        credential.apiKey &&
        !isMaskedSecret(credential.apiKey) &&
        !/^[a-zA-Z0-9._~+/-]+=*$/.test(credential.apiKey)
      )
        throw invalidInput("Invalid ERP API key");
    }
    if (
      connection.enabled &&
      (!connection.endpoint ||
        !connection.database ||
        connection.models.length === 0 ||
        connection.companyIds.length === 0 ||
        connection.credentials.length === 0)
    ) {
      throw invalidInput(
        "Enabled ERP connections require endpoint, database, business models and credentials",
      );
    }
  }
  if (erp.defaultConnectionId && !ids.has(erp.defaultConnectionId))
    throw invalidInput("ERP default connection does not exist");
}

export class ErpSettingsService {
  constructor(private readonly config: ErpConfigPort) {}

  private async load(tenantId: string) {
    const configs = await this.config.getTenantConfigs(tenantId).catch(() => {
      throw unavailable("ERP settings are unavailable");
    });
    const metadata = configs.find((row) => row.is_default);
    if (!metadata) return null;
    if (!metadata.uuid || (metadata.tenant_id && metadata.tenant_id !== tenantId))
      throw notFound("ERP configuration not found");
    const loaded = await this.config.getTenantConfigFor(tenantId, metadata.uuid).catch(() => {
      throw unavailable("ERP settings are unavailable");
    });
    if (!loaded) throw notFound("ERP configuration not found");
    return { id: metadata.uuid, erp: loaded.backend.settings.ERP ?? defaultErpSettings() };
  }

  async get(tenantId: string): Promise<ErpSettings> {
    const loaded = await this.load(tenantId);
    return maskErpSecrets(loaded?.erp ?? defaultErpSettings());
  }

  private restore(incoming: ErpSettings, stored?: ErpSettings): ErpSettings {
    validateErpSettings(incoming);
    const restored = restoreErpSecrets(incoming, stored);
    mapErpApiKeys(incoming, (value, connection, credential) => {
      const restoredValue = restored.connections
        .find((entry) => entry.id === connection.id)
        ?.credentials.find((entry) => entry.id === credential.id)?.apiKey;
      if (isMaskedSecret(value) && !restoredValue)
        throw invalidInput("Retype the ERP API key after changing its identity or destination");
      return value;
    });
    validateErpSettings(restored);
    return restored;
  }

  async test(
    tenantId: string,
    incoming: ErpConnection,
    credentialId: string,
    createReader: ErpReaderFactory = createOdooClient,
    signal?: AbortSignal,
  ): Promise<ErpConnectionTest> {
    const loaded = await this.load(tenantId);
    const restored = this.restore(
      { connections: [{ ...incoming, enabled: true }], defaultConnectionId: "" },
      loaded?.erp,
    );
    const connection = restored.connections[0];
    const credential = connection?.credentials.find((entry) => entry.id === credentialId);
    if (!connection || !credential) throw invalidInput("ERP credential does not exist");
    try {
      const identity = await createReader(connection, credential.apiKey).identity(signal);
      return { success: true, ...identity };
    } catch {
      return {
        success: false,
        error:
          "ERP connection test failed. Check the endpoint, database, API key and company access.",
      };
    }
  }

  async save(tenantId: string, userId: string, incoming: ErpSettings): Promise<ErpSettings> {
    const loaded = await this.load(tenantId);
    const restored = this.restore(incoming, loaded?.erp);
    await this.config
      .saveTenantConfig({
        id: loaded?.id ?? `config-${crypto.randomUUID()}`,
        tenant_id: tenantId,
        user_id: userId,
        ...(loaded ? {} : { name: "Default Config" }),
        is_default: true,
        settings: { ERP: restored },
      })
      .catch(() => {
        throw unavailable("ERP settings could not be saved");
      });
    return maskErpSecrets(restored);
  }
}
