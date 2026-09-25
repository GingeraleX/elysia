/**
 * The boot migration — re-encrypting the tenant configs written before
 * encryption existed.
 *
 * A deployment that upgrades to a build with encryption at rest has tenant
 * configs sitting in Weaviate in the clear. The read path rewrites a row the
 * moment somebody reads it, but a row nobody reads would stay in the clear
 * for ever, so the boot sweeps the collection.
 *
 * The sweep rewrites what a row holds and nothing else: it patches the two
 * properties the credentials live in, so the row keeps its identity, its
 * timestamps and every other value it had.
 */
import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import {
  encryptFrontendBlob,
  encryptSettingsBlob,
  frontendHoldsPlaintextSecrets,
  settingsHoldPlaintextSecrets,
} from "../crypto/secret-settings";
import { asRow, asString } from "./graphql-result";
import { errorMessage } from "./errors";
import { resolveEncryptionKey } from "../crypto/secrets";
import { logInfo, logWarn } from "../../shared/pipeline-logger";

/** The collection the tenant configs live in. */
const TENANT_CONFIG_CLASS = "TenantConfig";

/** How many objects one page holds. */
const PAGE_SIZE = 100;

type Row = Record<string, WeaviateField>;

/** What the sweep needs from its owner. */
export interface SecretMigrationDeps {
  getClient: () => Promise<V3Client>;
  /**
   * The key to encrypt with.
   *
   * The boot resolves it once and passes it in, so the sweep and the read
   * path agree on what a credential is encrypted with — and so a missing key
   * is reported once, before the sweep starts, rather than once per row.
   */
  key?: Buffer;
}

/** What the sweep did. */
export interface SecretMigrationReport {
  /** How many rows the sweep saw. */
  rows: number;
  /** How many of them were rewritten. */
  rewritten: number;
}

/** One row of the collection. */
interface ConfigObject {
  uuid: string;
  properties: Row;
}

/**
 * Read the two JSON blobs of a row.
 *
 * A malformed blob is no blob: a row whose settings are unreadable is not a
 * row whose credentials are in the clear, and rewriting it would replace
 * garbage with a valid envelope over nothing.
 */
function readBlob(properties: Row, field: string): Record<string, unknown> | null {
  const raw = asString(properties, field);
  if (!raw) return null;
  try {
    return asRow(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Rewrite one row's credentials, if they are in the clear.
 *
 * Returns whether the row was rewritten. A row that cannot be rewritten is
 * reported and skipped: the sweep's job is to encrypt what it can, and one
 * unwritable row must not stop the others.
 */
async function rewriteRow(
  getClient: () => Promise<V3Client>,
  object: ConfigObject,
  key: Buffer,
): Promise<boolean> {
  const settings = readBlob(object.properties, "settings_json");
  const frontend = readBlob(object.properties, "frontend_config_json");

  const settingsArePlain = settings !== null && settingsHoldPlaintextSecrets(settings);
  const frontendArePlain = frontend !== null && frontendHoldsPlaintextSecrets(frontend);
  if (!settingsArePlain && !frontendArePlain) return false;

  try {
    const collection = (await getClient()).collections.get<Row>(TENANT_CONFIG_CLASS);
    await collection.data.update({
      id: object.uuid,
      properties: {
        ...(settingsArePlain
          ? { settings_json: JSON.stringify(encryptSettingsBlob(settings ?? {}, key)) }
          : {}),
        ...(frontendArePlain
          ? { frontend_config_json: JSON.stringify(encryptFrontendBlob(frontend ?? {}, key)) }
          : {}),
      },
    });
    return true;
  } catch (e: unknown) {
    logWarn(`[migratePlaintextSecrets] Could not rewrite ${object.uuid}:`, errorMessage(e));
    return false;
  }
}

/**
 * Sweep the tenant configs and encrypt the credentials still in the clear.
 *
 * The sweep is idempotent: a row it has rewritten is recognised as encrypted
 * the next time, and left alone.
 */
export async function migratePlaintextSecrets(
  deps: SecretMigrationDeps,
): Promise<SecretMigrationReport> {
  // The key is resolved before the sweep starts: a deployment without one
  // cannot protect a credential, and that is worth knowing before a single
  // row is read.
  const key = deps.key ?? resolveEncryptionKey();
  const collection = (await deps.getClient()).collections.get<Row>(TENANT_CONFIG_CLASS);

  const report: SecretMigrationReport = { rows: 0, rewritten: 0 };
  let after: string | undefined;

  for (;;) {
    const page = await collection.query.fetchObjects({
      limit: PAGE_SIZE,
      ...(after ? { after } : {}),
    });

    for (const object of page.objects) {
      report.rows += 1;
      if (await rewriteRow(deps.getClient, object, key)) report.rewritten += 1;
    }

    if (page.objects.length < PAGE_SIZE) break;
    const [last] = page.objects.slice(-1);
    if (!last?.uuid) break;
    after = last.uuid;
  }

  if (report.rewritten > 0) {
    logInfo(
      `\n🔐 ENCRYPTED ${report.rewritten} of ${report.rows} tenant config(s) that held credentials in the clear`,
    );
  }
  return report;
}
