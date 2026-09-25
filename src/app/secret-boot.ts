/**
 * The boot's obligation about the credentials at rest.
 *
 * Two things have to be true before the server takes traffic:
 *
 *   1. the deployment has an encryption key. A boot without one would write
 *      every tenant credential in the clear, so the boot stops instead — it
 *      does not fall back to plaintext.
 *   2. the rows written before encryption existed are encrypted. The read path
 *      rewrites a row the moment somebody reads it, but a row nobody reads
 *      would stay in the clear for ever, so the boot sweeps the collection.
 *
 * The sweep runs after the schema pass, because it needs the TenantConfig
 * collection to exist. The key is resolved before the sweep starts rather than
 * once per row: a deployment without a key cannot protect a credential, and
 * that is worth knowing before a single row is read.
 */
import type { WeaviateClient as V3Client } from "weaviate-client";
import { resolveEncryptionKey } from "../infrastructure/crypto/secrets";
import { migratePlaintextSecrets } from "../infrastructure/weaviate/secret-migration";

/** What the boot needs from its owner. */
export interface SecretBootDeps {
  /** The Weaviate client the sweep reads and writes through. */
  getClient: () => Promise<V3Client>;
  /** The environment the key comes from. */
  env?: Record<string, string | undefined>;
}

/** What the boot did about the credentials. */
export interface SecretBootReport {
  /** How many tenant configs the sweep saw. */
  rows: number;
  /** How many of them were rewritten encrypted. */
  rewritten: number;
}

/**
 * Resolve the key and sweep the tenant configs.
 *
 * Throws when the deployment has no usable key: the boot treats that as a
 * reason not to start, because a backend that cannot encrypt a credential
 * must not be trusted to store one.
 */
export async function bootSecrets(deps: SecretBootDeps): Promise<SecretBootReport> {
  const key = resolveEncryptionKey(deps.env);
  const report = await migratePlaintextSecrets({ getClient: deps.getClient, key });
  return { rows: report.rows, rewritten: report.rewritten };
}
