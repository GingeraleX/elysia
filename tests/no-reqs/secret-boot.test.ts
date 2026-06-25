/**
 * The boot's obligation about the credentials at rest.
 *
 * Two things have to be true before the server takes traffic:
 *
 *   1. the deployment has an encryption key. A boot without one would write
 *      every tenant credential in the clear, so it stops instead.
 *   2. the rows written before encryption existed are encrypted. The read path
 *      rewrites a row when somebody reads it, but a row nobody reads would
 *      stay in the clear for ever.
 *
 * These tests pin the first rule hard — a missing key is not a warning, it is
 * a boot that does not happen — and the second one loosely, because the sweep
 * itself has its own tests.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import { at, entry } from "../support/narrow";
import {
  createTenantConfigRecorder,
  makeTenantConfigClient,
  type StoredRow,
  type TenantConfigFixture,
  type TenantConfigRecorder,
} from "../support/tenant-config-fake";
import { decryptSecret, resolveEncryptionKey } from "../../src/infrastructure/crypto/secrets";

let rows: StoredRow[] = [];
let recorder: TenantConfigRecorder = createTenantConfigRecorder();

const fixture: TenantConfigFixture = {
  get rows() {
    return rows;
  },
  get recorder() {
    return recorder;
  },
};

const { bootSecrets } = await import("../../src/app/secret-boot");

const storedRow = (uuid: string, properties: Record<string, unknown>): StoredRow => ({
  uuid,
  properties: { uuid, tenant_id: "t1", ...properties },
});

const client = async () => makeTenantConfigClient(fixture) as never;

beforeEach(() => {
  rows = [];
  recorder = createTenantConfigRecorder();
});

describe("the boot's obligation about the credentials at rest", () => {
  it("stops the boot when the deployment has no key", async () => {
    await expect(bootSecrets({ getClient: client, env: {} })).rejects.toThrow(/ENCRYPTION_KEY/);
  });

  it("stops the boot when the key is not 32 bytes", async () => {
    await expect(
      bootSecrets({ getClient: client, env: { ENCRYPTION_KEY: "aGVsbG8=" } }),
    ).rejects.toThrow(/32 bytes/);
  });

  it("stops the boot when the key is not base64", async () => {
    await expect(
      bootSecrets({ getClient: client, env: { ENCRYPTION_KEY: "not a key at all" } }),
    ).rejects.toThrow(/base64/);
  });

  it("encrypts a plaintext row with the key it resolved", async () => {
    rows = [
      storedRow("cfg-1", {
        settings_json: JSON.stringify({ API_KEYS: { gemini_api_key: "sk-legacy-plain" } }),
      }),
    ];

    await bootSecrets({ getClient: client });

    const update = at(recorder.updates, 0, "sweep update");
    const stored = JSON.parse(String(update.properties.settings_json)) as {
      API_KEYS: Record<string, string>;
    };
    const encrypted = entry(stored.API_KEYS, "gemini_api_key", "encrypted provider key");
    expect(encrypted).not.toBe("sk-legacy-plain");
    expect(decryptSecret(encrypted, resolveEncryptionKey())).toBe("sk-legacy-plain");
  });

  it("reports what it swept", async () => {
    rows = [
      storedRow("cfg-1", {
        settings_json: JSON.stringify({ API_KEYS: { gemini_api_key: "sk-legacy-plain" } }),
      }),
      storedRow("cfg-2", { settings_json: JSON.stringify({ BASE_MODEL: "qwen" }) }),
    ];

    const report = await bootSecrets({ getClient: client });

    expect(report.rows).toBe(2);
    expect(report.rewritten).toBe(1);
  });
});
