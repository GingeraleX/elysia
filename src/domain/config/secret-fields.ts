/**
 * Which configuration fields hold a credential, and what a masked one means.
 *
 * This is the policy the rest of the backend reads: the crypto module encrypts
 * the fields named here, and the routes mask the same fields on the way out.
 * Two lists in two places would drift, and a field that one of them forgot is
 * a credential stored in the clear.
 *
 * Pure, because a rule about what is secret does not need a filesystem, a
 * clock or a key.
 */

import type { ErpSettings, FrontendConfig, Settings } from "@enviria/contracts";
import { mapErpApiKeys, matchingErpApiKey } from "./erp-secrets";

export function maskErpSecrets(erp: ErpSettings): ErpSettings {
  return mapErpApiKeys(erp, (value) => (isMaskedSecret(value) ? value : maskSecret(value)));
}

export function restoreErpSecrets(incoming: ErpSettings, stored?: ErpSettings): ErpSettings {
  return mapErpApiKeys(incoming, (value, connection, credential) => {
    if (!isMaskedSecret(value)) return value;
    const original = matchingErpApiKey(stored, connection, credential);
    return value === maskSecret(original) ? original : "";
  });
}

/** The settings field that holds one entry per provider. */
export const API_KEYS_FIELD = "API_KEYS";

/** The settings fields that hold a credential. */
export const SETTINGS_SECRET_FIELDS = ["WCD_API_KEY"] as const;

/** The frontend-config fields that hold a credential. */
export const FRONTEND_SECRET_FIELDS = ["save_location_wcd_api_key"] as const;

/**
 * The marker a masked secret carries.
 *
 * A credential that crosses the wire to a browser is shown masked, and the
 * browser sends the mask back when the user did not retype the secret. The
 * marker therefore has to be something no real credential starts with, and it
 * has to be recognisable by the write path — which is where the decision
 * "did this change, or is this the same secret I already hold?" is made.
 */
export const MASK_PREFIX = "****";

/**
 * The masked form of a credential: the marker plus, for a long enough secret,
 * its last four characters.
 *
 * The last four are there so a reader can tell two keys apart in the settings
 * list. A secret shorter than nine characters is shown as the marker alone —
 * otherwise the "tail" would be the whole secret.
 */
export function maskSecret(value: string): string {
  if (value === "") return "";
  return value.length > 8 ? `${MASK_PREFIX}${value.slice(-4)}` : MASK_PREFIX;
}

/** Whether a value is a masked credential rather than a credential. */
export function isMaskedSecret(value: string): boolean {
  return value.startsWith(MASK_PREFIX);
}

/**
 * A settings object whose credentials are masked.
 *
 * The backend needs the credentials, so it decrypts them on the way in; it has
 * no reason to hand them back out. Masking here — rather than in each route —
 * is what keeps the two lists above honest: the fields that are encrypted on
 * the way in are the fields that are masked on the way out, because both read
 * this module.
 *
 * A credential that is already masked stays masked: masking twice would give
 * the mask a tail of its own.
 */
export function maskSettingsSecrets(settings: Settings): Settings {
  const apiKeys: Record<string, string> = {};
  for (const [name, value] of Object.entries(settings[API_KEYS_FIELD] ?? {})) {
    apiKeys[name] = isMaskedSecret(value) ? value : maskSecret(value);
  }

  const masked: Settings = { ...settings, [API_KEYS_FIELD]: apiKeys };
  if (settings.ERP) masked.ERP = maskErpSecrets(settings.ERP);
  for (const field of SETTINGS_SECRET_FIELDS) {
    const value = masked[field];
    if (typeof value === "string") masked[field] = maskSecret(value);
  }
  return masked;
}

/**
 * A frontend-config object whose credentials are masked.
 *
 * The frontend-config counterpart of {@link maskSettingsSecrets}.
 */
export function maskFrontendSecrets(config: FrontendConfig): FrontendConfig {
  const masked: FrontendConfig = { ...config };
  for (const field of FRONTEND_SECRET_FIELDS) {
    const value = masked[field];
    if (typeof value === "string") masked[field] = maskSecret(value);
  }
  return masked;
}
