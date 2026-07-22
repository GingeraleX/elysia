import { Filters, type WeaviateClient as V3Client, type WeaviateField } from "weaviate-client";
import { asBoolean, asIsoString, asRow, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
import type { BackendConfig, FrontendConfig, Settings } from "../../domain/config/defaults";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../domain/config/defaults";
import {
  decryptFrontendSecrets,
  decryptSettingsSecrets,
  encryptFrontendBlob,
  encryptFrontendSecrets,
  encryptSettingsBlob,
  encryptSettingsSecrets,
  frontendHoldsPlaintextSecrets,
  restoreMaskedFrontendSecrets,
  restoreMaskedSecrets,
  settingsHoldPlaintextSecrets,
} from "../crypto/secret-settings";
import { errorMessage } from "./errors";
import { logWarn } from "../../shared/pipeline-logger";

/**
 * Tenant configs: the BackendConfig + FrontendConfig rows stored in the
 * TenantConfig collection, one row per logical config id.
 *
 * The same narrow port the other repositories take — the client and one retry
 * policy — so a fake can drive it offline.
 */
export interface TenantConfigPort {
  v3(): Promise<V3Client>;
  retry<T>(fn: () => Promise<T>): Promise<T>;
}

/** Rows come back as an open record; fields are read through the coercions. */
type Row = Record<string, WeaviateField>;

/** A loaded config: the two documents plus the row's identity. */
export interface LoadedTenantConfig {
  backend: BackendConfig;
  frontend: FrontendConfig;
  weaviate_id?: string;
  created_at?: string;
}

/** A TenantConfig registry row (list metadata). */
export interface TenantConfigRow {
  uuid?: string;
  tenant_id?: string;
  user_id?: string;
  config_name?: string;
  is_default?: boolean;
  updated_at?: string;
  created_at?: string;
  _additional?: { id?: string };
  [key: string]: unknown;
}

function toTenantConfigRow(row: GraphQLRow, objectId?: string): TenantConfigRow {
  return {
    uuid: asString(row, "uuid"),
    tenant_id: asString(row, "tenant_id"),
    user_id: asString(row, "user_id"),
    config_name: asString(row, "config_name"),
    is_default: asBoolean(row, "is_default"),
    updated_at: asIsoString(row, "updated_at"),
    created_at: asIsoString(row, "created_at"),
    _additional: objectId ? { id: objectId } : undefined,
  };
}

export class TenantConfigStore {
  constructor(private readonly port: TenantConfigPort) {}

  async clearDefaultConfigs(tenantId: string, exceptConfigId: string): Promise<void> {
    return this.port.retry(async () => {
      const configs = await this.getTenantConfigs(tenantId);
      if (configs.length === 0) return;
      const collection = (await this.port.v3()).collections.get<Row>("TenantConfig");
      for (const cfg of configs) {
        if (cfg.uuid !== exceptConfigId && cfg.is_default && cfg._additional?.id) {
          // data.update is the PATCH v2's merger() issued. The old updater() here was
          // a PUT whose payload is only { is_default }, and Weaviate's PUT replaces
          // every property it is not given: clearing the default flag nulled
          // config_name, tenant_id, settings_json and even uuid, leaving a config
          // that no longer lists under its tenant nor resolves by its logical id.
          await collection.data
            .update({
              id: cfg._additional.id,
              properties: { is_default: false },
            })
            .catch((e: Error) =>
              logWarn(`[clearDefaultConfigs] Failed to clear default on ${cfg.uuid}:`, e.message),
            );
        }
      }
    });
  }

  /**
   * Get all configs for a tenant, returning BackendConfig list metadata
   */
  async getTenantConfigs(tenantId: string): Promise<TenantConfigRow[]> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("TenantConfig");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("tenant_id").equal(tenantId),
      });

      return objects.map((object) => toTenantConfigRow(object.properties, object.uuid));
    });
  }

  /**
   * Get a single full config (BackendConfig + FrontendConfig) by config UUID,
   * whichever tenant owns it.
   *
   * Callers that serve a tenant want {@link getTenantConfigFor} instead: this
   * one answers for any row in the collection, so a config id on its own is
   * enough to read another tenant's settings.
   */
  async getTenantConfig(configId: string): Promise<LoadedTenantConfig | null> {
    return this.loadConfig(configId);
  }

  /**
   * Get a single full config, but only if `tenantId` owns it.
   *
   * The tenant is part of the query rather than a check afterwards, so a row
   * belonging to another tenant is never read at all: there is nothing to
   * compare, nothing to leak, and the answer is the same "not found" a wrong
   * id gives.
   */
  async getTenantConfigFor(tenantId: string, configId: string): Promise<LoadedTenantConfig | null> {
    return this.loadConfig(configId, tenantId);
  }

  /** The one read, with the tenant filter optional. */
  private async loadConfig(
    configId: string,
    tenantId?: string,
  ): Promise<LoadedTenantConfig | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("TenantConfig");
      const byUuid = collection.filter.byProperty("uuid").equal(configId);
      const filters =
        tenantId === undefined
          ? byUuid
          : Filters.and(byUuid, collection.filter.byProperty("tenant_id").equal(tenantId));
      const { objects } = await collection.query.fetchObjects({
        filters,
        limit: 1,
      });

      const object = objects[0];
      if (!object) return null;
      const raw: GraphQLRow = object.properties;

      let settings = defaultSettings();
      let storedSettings: Record<string, unknown> | null = null;
      try {
        const settingsJson = asString(raw, "settings_json");
        const parsed = settingsJson ? asRow(JSON.parse(settingsJson)) : null;
        if (parsed) {
          storedSettings = parsed;
          settings = { ...settings, ...parsed };
        }
      } catch {
        /* ignore malformed settings_json */
      }

      let frontendCfg = defaultFrontendConfig();
      let storedFrontend: Record<string, unknown> | null = null;
      try {
        const frontendJson = asString(raw, "frontend_config_json");
        const parsed = frontendJson ? asRow(JSON.parse(frontendJson)) : null;
        if (parsed) {
          storedFrontend = parsed;
          frontendCfg = { ...frontendCfg, ...parsed };
        }
      } catch {
        /* ignore malformed frontend_config_json */
      }

      // The credentials come back in the clear: the backend has to be able to
      // call the provider with them. What is stored is a different matter.
      const decryptedSettings = decryptSettingsSecrets(settings);
      const decryptedFrontend = decryptFrontendSecrets(frontendCfg);

      // A row written before encryption existed is rewritten the next time it
      // is read, so a tenant that never re-saves its settings still ends up
      // encrypted — and the rewrite is a patch of the two properties, not a
      // replacement of the row.
      await this.rewritePlaintextSecrets(object.uuid, storedSettings, storedFrontend);

      const backend: BackendConfig = {
        id: asString(raw, "uuid") ?? "",
        name: asString(raw, "config_name") || "New Config",
        style: asString(raw, "style") || "Informative, polite and friendly.",
        agent_description: asString(raw, "agent_description") || "",
        end_goal: asString(raw, "end_goal") || "",
        branch_initialisation: asString(raw, "branch_initialisation") || "one_branch",
        settings: decryptedSettings,
      };

      return {
        backend,
        frontend: decryptedFrontend,
        weaviate_id: object.uuid,
        created_at: asIsoString(raw, "created_at"),
      };
    });
  }

  /**
   * Rewrite a row whose credentials are still in the clear.
   *
   * The decision is made on what the ROW holds, not on what the merged
   * settings hold: the defaults carry the deployment's own Weaviate key, and
   * migrating on that basis would rewrite every row on every read. The
   * rewrite is a patch of the two properties — the row keeps its identity,
   * its timestamps and every value it had.
   */
  private async rewritePlaintextSecrets(
    objectId: string | undefined,
    storedSettings: Record<string, unknown> | null,
    storedFrontend: Record<string, unknown> | null,
  ): Promise<void> {
    if (!objectId) return;

    const settingsArePlain =
      storedSettings !== null && settingsHoldPlaintextSecrets(storedSettings);
    const frontendIsPlain =
      storedFrontend !== null && frontendHoldsPlaintextSecrets(storedFrontend);
    if (!settingsArePlain && !frontendIsPlain) return;

    try {
      const collection = (await this.port.v3()).collections.get<Row>("TenantConfig");
      await collection.data.update({
        id: objectId,
        properties: {
          ...(settingsArePlain
            ? { settings_json: JSON.stringify(encryptSettingsBlob(storedSettings ?? {})) }
            : {}),
          ...(frontendIsPlain
            ? { frontend_config_json: JSON.stringify(encryptFrontendBlob(storedFrontend ?? {})) }
            : {}),
        },
      });
    } catch (e: unknown) {
      // A row that cannot be rewritten still reads. The next save encrypts it.
      logWarn(`[rewritePlaintextSecrets] Could not rewrite ${objectId}:`, errorMessage(e));
    }
  }

  /**
   * Create or update a full tenant config (BackendConfig + FrontendConfig)
   */
  async saveTenantConfig(config: {
    id: string;
    tenant_id: string;
    user_id?: string;
    name?: string;
    is_default?: boolean;
    backend?: Partial<BackendConfig>;
    settings?: Partial<Settings>;
    frontend?: Partial<FrontendConfig>;
  }): Promise<unknown> {
    return this.port.retry(async () => {
      const existing = await this.getTenantConfig(config.id);

      // Merge with existing or defaults
      const existingBackend = existing?.backend || defaultBackendConfig(config.id);
      const existingFrontend = existing?.frontend || defaultFrontendConfig();

      const mergedSettings: Settings = {
        ...existingBackend.settings,
        ...(config.backend?.settings || {}),
        ...(config.settings || {}),
      };

      const mergedBackend: BackendConfig = {
        ...existingBackend,
        ...(config.backend || {}),
        id: config.id,
        name: config.name || config.backend?.name || existingBackend.name,
        settings: mergedSettings,
      };

      const mergedFrontend: FrontendConfig = {
        ...existingFrontend,
        ...(config.frontend || {}),
      };

      // A masked credential means "the user did not change this", not "the user
      // set the credential to four asterisks". The stored one is put back
      // before anything is written, so opening the settings screen and saving
      // it cannot break the tenant's provider access.
      const settingsToStore = restoreMaskedSecrets(mergedSettings, existingBackend.settings);
      const frontendToStore = restoreMaskedFrontendSecrets(mergedFrontend, existingFrontend);

      if (existing?.weaviate_id) {
        // Delete and recreate, exactly as the v2 flow did: the row is replaced
        // rather than merged, so created_at has to be carried over by hand below.
        const collection = (await this.port.v3()).collections.get<Row>("TenantConfig");
        await collection.data.deleteById(existing.weaviate_id).catch(() => false);
      }

      const now = new Date().toISOString();
      const configProperties: Row = {
        uuid: config.id,
        tenant_id: config.tenant_id,
        user_id: config.user_id || "",
        config_name: mergedBackend.name,
        is_default: config.is_default ?? false,
        style: mergedBackend.style,
        agent_description: mergedBackend.agent_description,
        end_goal: mergedBackend.end_goal,
        branch_initialisation: mergedBackend.branch_initialisation,
        settings_json: JSON.stringify(encryptSettingsSecrets(settingsToStore)),
        frontend_config_json: JSON.stringify(encryptFrontendSecrets(frontendToStore)),
        // The row is replaced, not patched, so created_at has to be carried over by
        // hand: it is the only record of when the config was first written, and
        // setting it only on create used to re-date every config on every save.
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };

      const result = await (await this.port.v3()).collections.get<Row>("TenantConfig").data.insert({
        properties: configProperties,
      });

      return { id: result };
    });
  }

  /**
   * Delete a tenant config by its logical UUID
   */
  async deleteTenantConfig(configId: string): Promise<void> {
    return this.port.retry(async () => {
      const existing = await this.getTenantConfig(configId);
      if (!existing?.weaviate_id) {
        throw new Error(`Config not found: ${configId}`);
      }
      await (
        await this.port.v3()
      ).collections
        .get<Row>("TenantConfig")
        .data.deleteById(existing.weaviate_id);
    });
  }
}
