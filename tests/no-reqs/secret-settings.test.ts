/**
 * The secret policy applied to a whole configuration.
 *
 * The envelope is tested in `secrets.test.ts`; this file pins what the backend
 * does with a tenant's settings as a whole — which fields are treated as
 * credentials, that the round trip leaves everything else alone, and that a
 * masked credential coming back from the settings screen means "unchanged"
 * rather than "set the key to four asterisks".
 */
import { describe, expect, it } from "bun:test";
import { defaultFrontendConfig, defaultSettings } from "../../src/domain/config/defaults";
import type { ErpConnection } from "@enviria/contracts";
import { maskSecret, maskSettingsSecrets } from "../../src/domain/config/secret-fields";
import {
  decryptFrontendSecrets,
  decryptSettingsBlob,
  decryptSettingsSecrets,
  encryptSettingsBlob,
  encryptFrontendSecrets,
  encryptSettingsSecrets,
  frontendHoldsPlaintextSecrets,
  restoreMaskedFrontendSecrets,
  restoreMaskedSecrets,
  settingsHoldPlaintextSecrets,
} from "../../src/infrastructure/crypto/secret-settings";

const KEY = Buffer.alloc(32, 7);

function erpConnection(patch: Partial<ErpConnection> = {}): ErpConnection {
  return {
    id: "odoo",
    name: "ERP",
    provider: "odoo",
    enabled: true,
    endpoint: "http://odoo:8069",
    database: "business",
    host: "erp.example.test",
    companyIds: [1],
    limit: 25,
    models: ["sale.order"],
    credentials: [
      { id: "sales", name: "Sales", apiKey: crypto.randomUUID(), userIds: ["sales-user"] },
    ],
    ...patch,
  };
}

function erpSettings(connection = erpConnection()) {
  return defaultSettings({
    ERP: { connections: [connection], defaultConnectionId: connection.id },
  });
}

function firstErpKey(settings: ReturnType<typeof defaultSettings>): string | undefined {
  return settings.ERP?.connections[0]?.credentials[0]?.apiKey;
}

describe("nested ERP secrets", () => {
  it("encrypts, decrypts and masks every nested credential without mutating input", () => {
    const settings = erpSettings();
    const plaintext = firstErpKey(settings);
    const encrypted = encryptSettingsSecrets(settings, KEY);
    expect(firstErpKey(encrypted)).not.toBe(plaintext);
    expect(decryptSettingsSecrets(encrypted, KEY)).toEqual(settings);
    const masked = maskSettingsSecrets(settings);
    expect(firstErpKey(masked)).toBe(maskSecret(plaintext ?? ""));
    expect(maskSettingsSecrets(masked)).toEqual(masked);
    expect(firstErpKey(settings)).toBe(plaintext);
    expect(settingsHoldPlaintextSecrets(settings)).toBe(true);
    expect(settingsHoldPlaintextSecrets(encrypted)).toBe(false);
  });

  it("traverses legacy blobs while leaving unrelated fields untouched", () => {
    const secret = crypto.randomUUID();
    const blob = {
      ERP: { extra: "keep", connections: [{ credentials: [{ apiKey: secret, extra: 7 }] }] },
    };
    const encrypted = encryptSettingsBlob(blob, KEY);
    expect(JSON.stringify(encrypted)).not.toContain(secret);
    expect(settingsHoldPlaintextSecrets(blob)).toBe(true);
    expect(settingsHoldPlaintextSecrets(encrypted)).toBe(false);
    expect(decryptSettingsBlob(encrypted, KEY)).toEqual({ ...blob, API_KEYS: {} });
  });

  it("restores unchanged masks only for their existing identities and destination", () => {
    const stored = erpSettings();
    expect(restoreMaskedSecrets(maskSettingsSecrets(stored), stored)).toEqual(stored);
  });

  for (const patch of [
    { id: "other" },
    { endpoint: "https://attacker.example.test" },
    { database: "other" },
    { host: "other.example.test" },
  ]) {
    it(`does not restore a key when ${Object.keys(patch)[0]} changed`, () => {
      const connection = erpConnection();
      const stored = erpSettings(connection);
      const incoming = maskSettingsSecrets(erpSettings({ ...connection, ...patch }));
      expect(firstErpKey(restoreMaskedSecrets(incoming, stored))).toBe("");
    });
  }

  it("does not copy a mask to a new credential or restore a changed mask", () => {
    const stored = erpSettings();
    const incoming = maskSettingsSecrets(stored);
    const credential = incoming.ERP?.connections[0]?.credentials[0];
    if (!credential) throw new Error("missing fixture credential");
    credential.id = "other";
    expect(firstErpKey(restoreMaskedSecrets(incoming, stored))).toBe("");
    credential.id = "sales";
    credential.apiKey = "****different";
    expect(firstErpKey(restoreMaskedSecrets(incoming, stored))).toBe("");
  });

  it("keeps empty and absent ERP settings empty", () => {
    expect(encryptSettingsSecrets(defaultSettings(), KEY).ERP).toEqual(defaultSettings().ERP);
    const stored = erpSettings(erpConnection({ credentials: [] }));
    expect(settingsHoldPlaintextSecrets(stored)).toBe(false);
    expect(decryptSettingsSecrets(encryptSettingsSecrets(stored, KEY), KEY)).toEqual(stored);
  });
});

describe("the settings secrets", () => {
  it("the provider keys are encrypted and decrypted as a whole", () => {
    const settings = defaultSettings({ API_KEYS: { gemini_api_key: "sk-gemini-secret" } });

    const stored = encryptSettingsSecrets(settings, KEY);

    expect(JSON.stringify(stored)).not.toContain("sk-gemini-secret");
    expect(stored.API_KEYS.gemini_api_key).not.toBe("sk-gemini-secret");
    expect(decryptSettingsSecrets(stored, KEY).API_KEYS.gemini_api_key).toBe("sk-gemini-secret");
  });

  it("the Weaviate key is encrypted", () => {
    const settings = defaultSettings({ WCD_API_KEY: "weaviate-secret" });

    const stored = encryptSettingsSecrets(settings, KEY);

    expect(JSON.stringify(stored)).not.toContain("weaviate-secret");
    expect(decryptSettingsSecrets(stored, KEY).WCD_API_KEY).toBe("weaviate-secret");
  });

  it("everything else in the settings is left alone", () => {
    const settings = defaultSettings({ BASE_MODEL: "qwen", API_KEYS: { gemini_api_key: "sk-x" } });

    const stored = encryptSettingsSecrets(settings, KEY);

    expect(stored.BASE_MODEL).toBe("qwen");
    expect(stored.CLOUD_BASE_PROVIDER).toBe(settings.CLOUD_BASE_PROVIDER);
  });

  it("a legacy plaintext settings object reads unchanged", () => {
    const settings = defaultSettings({ API_KEYS: { gemini_api_key: "sk-plain" } });

    const read = decryptSettingsSecrets(settings, KEY);

    expect(read.API_KEYS.gemini_api_key).toBe("sk-plain");
    expect(settingsHoldPlaintextSecrets(settings)).toBe(true);
  });

  it("encrypted settings do not report a plaintext secret", () => {
    const settings = defaultSettings({ API_KEYS: { gemini_api_key: "sk-x" } });

    expect(settingsHoldPlaintextSecrets(encryptSettingsSecrets(settings, KEY))).toBe(false);
  });

  it("an empty credential is not a plaintext secret", () => {
    // Most tenants have no key for most providers. An empty value is the
    // absence of a credential, not a credential in the clear.
    expect(settingsHoldPlaintextSecrets(defaultSettings())).toBe(false);
  });
});

describe("a masked credential", () => {
  it("keeps the stored one when the user did not retype it", () => {
    const stored = defaultSettings({ API_KEYS: { gemini_api_key: "sk-real" } });
    const incoming = defaultSettings({
      API_KEYS: { gemini_api_key: maskSecret("sk-real") },
      BASE_MODEL: "changed",
    });

    const merged = restoreMaskedSecrets(incoming, stored);

    expect(merged.API_KEYS.gemini_api_key).toBe("sk-real");
    expect(merged.BASE_MODEL).toBe("changed");
  });

  it("is replaced when the user retyped the credential", () => {
    const stored = defaultSettings({ API_KEYS: { gemini_api_key: "sk-real" } });
    const incoming = defaultSettings({ API_KEYS: { gemini_api_key: "sk-new" } });

    expect(restoreMaskedSecrets(incoming, stored).API_KEYS.gemini_api_key).toBe("sk-new");
  });

  it("keeps the stored Weaviate key when the user did not retype it", () => {
    const stored = defaultSettings({ WCD_API_KEY: "weaviate-real" });
    const incoming = defaultSettings({ WCD_API_KEY: maskSecret("weaviate-real") });

    expect(restoreMaskedSecrets(incoming, stored).WCD_API_KEY).toBe("weaviate-real");
  });

  it("is not a credential the backend can use", () => {
    // The mask is a display form. It must never be what the backend sends to a
    // provider, so it is not a secret and it is not stored as one.
    expect(maskSecret("sk-real-secret")).not.toBe("sk-real-secret");
  });
});

describe("the frontend config secrets", () => {
  it("the Weaviate key is encrypted", () => {
    const config = defaultFrontendConfig({ save_location_wcd_api_key: "weaviate-secret" });

    const stored = encryptFrontendSecrets(config, KEY);

    expect(JSON.stringify(stored)).not.toContain("weaviate-secret");
    expect(decryptFrontendSecrets(stored, KEY).save_location_wcd_api_key).toBe("weaviate-secret");
    expect(frontendHoldsPlaintextSecrets(stored)).toBe(false);
    expect(frontendHoldsPlaintextSecrets(config)).toBe(true);
  });

  it("a masked key keeps the stored one", () => {
    const stored = defaultFrontendConfig({ save_location_wcd_api_key: "weaviate-real" });
    const incoming = defaultFrontendConfig({
      save_location_wcd_api_key: maskSecret("weaviate-real"),
    });

    expect(restoreMaskedFrontendSecrets(incoming, stored).save_location_wcd_api_key).toBe(
      "weaviate-real",
    );
  });
});
