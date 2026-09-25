/**
 * Encrypting a configuration's secrets — the policy applied to a whole object.
 *
 * The envelope in `secrets.ts` encrypts one string. This module applies it to
 * the two configuration objects a tenant owns, using the field lists in
 * `domain/config/secret-fields.ts` so that what gets encrypted here and what
 * gets masked on the way out are the same fields.
 *
 * The functions come in two shapes, and the difference matters:
 *
 *   - the **blob** functions read a JSON object as it was stored, and touch
 *     only the fields that are there. A migration uses them: it rewrites what
 *     a row holds and leaves everything else alone.
 *   - the **typed** functions take a whole `Settings` or `FrontendConfig` and
 *     return one. The store uses them, because that is what it merges.
 *
 * Three operations, and they are deliberately not one:
 *
 *   - **encrypt** on the way in, so nothing is stored in the clear;
 *   - **decrypt** on the way out, so the backend can use the credential;
 *   - **restore** on the way in as well, because a masked credential arriving
 *     from a browser means "the user did not change this", not "the user set
 *     the credential to four asterisks".
 */
import type { FrontendConfig, Settings } from "@enviria/contracts";
import {
  API_KEYS_FIELD,
  FRONTEND_SECRET_FIELDS,
  SETTINGS_SECRET_FIELDS,
  isMaskedSecret,
  restoreErpSecrets,
} from "../../domain/config/secret-fields";
import { mapErpApiKeys } from "../../domain/config/erp-secrets";
import { decryptSecret, encryptSecret, isEncryptedSecret, resolveEncryptionKey } from "./secrets";

/** The provider keys of a blob, encrypted. An absent map is an empty map. */
function encryptApiKeys(apiKeys: unknown, key: Buffer): Record<string, string> {
  const encrypted: Record<string, string> = {};
  if (!apiKeys || typeof apiKeys !== "object") return encrypted;
  for (const [name, value] of Object.entries(apiKeys as Record<string, unknown>)) {
    encrypted[name] = typeof value === "string" ? encryptSecret(value, key) : "";
  }
  return encrypted;
}

/** The provider keys of a blob, decrypted. */
function decryptApiKeys(apiKeys: unknown, key: Buffer): Record<string, string> {
  const decrypted: Record<string, string> = {};
  if (!apiKeys || typeof apiKeys !== "object") return decrypted;
  for (const [name, value] of Object.entries(apiKeys as Record<string, unknown>)) {
    decrypted[name] = typeof value === "string" ? decryptSecret(value, key) : "";
  }
  return decrypted;
}

/** A blob with the named fields encrypted, and everything else untouched. */
function encryptFields(
  blob: Record<string, unknown>,
  fields: readonly string[],
  key: Buffer,
): Record<string, unknown> {
  const encrypted: Record<string, unknown> = { ...blob };
  for (const field of fields) {
    const value = encrypted[field];
    if (typeof value === "string") encrypted[field] = encryptSecret(value, key);
  }
  return encrypted;
}

/** A blob with the named fields decrypted, and everything else untouched. */
function decryptFields(
  blob: Record<string, unknown>,
  fields: readonly string[],
  key: Buffer,
): Record<string, unknown> {
  const decrypted: Record<string, unknown> = { ...blob };
  for (const field of fields) {
    const value = decrypted[field];
    if (typeof value === "string") decrypted[field] = decryptSecret(value, key);
  }
  return decrypted;
}

/** A settings blob with every credential encrypted. */
export function encryptSettingsBlob(
  blob: Record<string, unknown>,
  key?: Buffer,
): Record<string, unknown> {
  const k = key ?? resolveEncryptionKey();
  return encryptFields(
    {
      ...blob,
      [API_KEYS_FIELD]: encryptApiKeys(blob[API_KEYS_FIELD], k),
      ...("ERP" in blob
        ? { ERP: mapErpApiKeys(blob.ERP, (value) => encryptSecret(value, k)) }
        : {}),
    },
    SETTINGS_SECRET_FIELDS,
    k,
  );
}

/** A settings blob with every credential decrypted. */
export function decryptSettingsBlob(
  blob: Record<string, unknown>,
  key?: Buffer,
): Record<string, unknown> {
  const k = key ?? resolveEncryptionKey();
  return decryptFields(
    {
      ...blob,
      [API_KEYS_FIELD]: decryptApiKeys(blob[API_KEYS_FIELD], k),
      ...("ERP" in blob
        ? { ERP: mapErpApiKeys(blob.ERP, (value) => decryptSecret(value, k)) }
        : {}),
    },
    SETTINGS_SECRET_FIELDS,
    k,
  );
}

/** A frontend-config blob with every credential encrypted. */
export function encryptFrontendBlob(
  blob: Record<string, unknown>,
  key?: Buffer,
): Record<string, unknown> {
  return encryptFields(blob, FRONTEND_SECRET_FIELDS, key ?? resolveEncryptionKey());
}

/** A frontend-config blob with every credential decrypted. */
export function decryptFrontendBlob(
  blob: Record<string, unknown>,
  key?: Buffer,
): Record<string, unknown> {
  return decryptFields(blob, FRONTEND_SECRET_FIELDS, key ?? resolveEncryptionKey());
}

/** The settings with every credential encrypted. */
export function encryptSettingsSecrets(settings: Settings, key?: Buffer): Settings {
  return encryptSettingsBlob(settings, key) as Settings;
}

/** The settings with every credential decrypted. */
export function decryptSettingsSecrets(settings: Settings, key?: Buffer): Settings {
  return decryptSettingsBlob(settings, key) as Settings;
}

/** The frontend config with every credential encrypted. */
export function encryptFrontendSecrets(config: FrontendConfig, key?: Buffer): FrontendConfig {
  return encryptFrontendBlob(config, key) as FrontendConfig;
}

/** The frontend config with every credential decrypted. */
export function decryptFrontendSecrets(config: FrontendConfig, key?: Buffer): FrontendConfig {
  return decryptFrontendBlob(config, key) as FrontendConfig;
}

/**
 * Whether a settings blob still holds a credential in the clear.
 *
 * This is the migration's question: a row written before encryption existed
 * holds plaintext, and it has to be rewritten.
 *
 * The blob is read as unknown data on purpose — the question is asked of what
 * a ROW holds, and a row is whatever JSON was written into it. The merged
 * settings would answer differently: they carry the deployment's own Weaviate
 * key from the defaults, and migrating on that basis would rewrite every row
 * on every read.
 */
export function settingsHoldPlaintextSecrets(settings: Record<string, unknown>): boolean {
  let erpHoldsPlaintext = false;
  mapErpApiKeys(settings.ERP, (value) => {
    if (value !== "" && !isEncryptedSecret(value)) erpHoldsPlaintext = true;
    return value;
  });
  if (erpHoldsPlaintext) return true;
  const apiKeys = settings[API_KEYS_FIELD];
  if (apiKeys && typeof apiKeys === "object") {
    for (const value of Object.values(apiKeys as Record<string, unknown>)) {
      if (typeof value === "string" && value !== "" && !isEncryptedSecret(value)) return true;
    }
  }
  for (const field of SETTINGS_SECRET_FIELDS) {
    const value = settings[field];
    if (typeof value === "string" && value !== "" && !isEncryptedSecret(value)) return true;
  }
  return false;
}

/** Whether a frontend-config blob still holds a credential in the clear. */
export function frontendHoldsPlaintextSecrets(config: Record<string, unknown>): boolean {
  for (const field of FRONTEND_SECRET_FIELDS) {
    const value = config[field];
    if (typeof value === "string" && value !== "" && !isEncryptedSecret(value)) return true;
  }
  return false;
}

/**
 * Put the stored credential back where the incoming one is a mask.
 *
 * The settings screen shows a masked credential and sends it back unchanged
 * when the user edits something else. Writing that mask over the stored
 * credential would silently break the tenant's provider access, so a masked
 * incoming value means "keep what you have".
 */
export function restoreMaskedSecrets(incoming: Settings, stored: Settings): Settings {
  const restored: Settings = { ...incoming };
  if (incoming.ERP) restored.ERP = restoreErpSecrets(incoming.ERP, stored.ERP);

  const apiKeys: Record<string, string> = { ...incoming[API_KEYS_FIELD] };
  for (const [name, value] of Object.entries(incoming[API_KEYS_FIELD] ?? {})) {
    if (!isMaskedSecret(value)) continue;
    const storedValue = stored[API_KEYS_FIELD]?.[name];
    // A mask stands for a credential this backend holds. If it holds none,
    // there is no credential: storing the mask would send four asterisks to a
    // provider as if they were a key.
    apiKeys[name] = storedValue ?? "";
  }
  restored[API_KEYS_FIELD] = apiKeys;

  for (const field of SETTINGS_SECRET_FIELDS) {
    if (isMaskedSecret(incoming[field])) restored[field] = stored[field];
  }
  return restored;
}

/** The frontend-config counterpart of {@link restoreMaskedSecrets}. */
export function restoreMaskedFrontendSecrets(
  incoming: FrontendConfig,
  stored: FrontendConfig,
): FrontendConfig {
  const restored: FrontendConfig = { ...incoming };
  for (const field of FRONTEND_SECRET_FIELDS) {
    if (isMaskedSecret(incoming[field])) restored[field] = stored[field];
  }
  return restored;
}
