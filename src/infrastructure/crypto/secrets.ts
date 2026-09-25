/**
 * The secret envelope — how a tenant's provider key is stored.
 *
 * Upstream Elysia encrypts the tenant's API keys with Fernet before they go
 * into Weaviate (`elysia/api/utils/encryption.py`). The idea is upstream's; the
 * algorithm is this project's choice: AES-256-GCM from `node:crypto`, which
 * needs no third-party dependency and authenticates as well as encrypts.
 *
 * Three properties the format guarantees:
 *
 *   1. **Authenticated.** GCM's tag is checked on every read, so a tampered
 *      envelope is refused rather than decrypted into nonsense.
 *   2. **Versioned.** Every envelope says which version wrote it, so a future
 *      format can be introduced without guessing what an old row holds.
 *   3. **Recognisable.** An envelope starts with `enc:`, so a stored value can
 *      be told apart from a legacy plaintext one without an extra column.
 *
 * The key comes from the environment and is never written anywhere: a key that
 * lives beside the data it protects protects nothing.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Every envelope starts with this. */
const ENVELOPE_PREFIX = "enc:";

/** The envelope version this build writes. */
const ENVELOPE_VERSION = 1;

/** The marker of the version this build writes. */
const ENVELOPE_MARKER = `${ENVELOPE_PREFIX}v${ENVELOPE_VERSION}:`;

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The key is missing, malformed, or not 32 bytes. */
export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretKeyError";
  }
}

/** The envelope is unreadable, or was not written by this key. */
export class SecretDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretDecryptionError";
  }
}

/** The envelope's payload, as stored. */
interface EnvelopePayload {
  v: number;
  iv: string;
  tag: string;
  data: string;
}

/**
 * The encryption key, from the environment.
 *
 * The key must be base64 for exactly 32 bytes — what `openssl rand -base64 32`
 * prints. The check is on the decoded length and on the encoding itself: a
 * passphrase that happens to decode to something long enough is not a key, and
 * accepting one would mean a deployment encrypting with a key nobody can
 * reproduce.
 */
export function resolveEncryptionKey(
  env: Record<string, string | undefined> = process.env,
): Buffer {
  const raw = env.ENCRYPTION_KEY?.trim();
  if (!raw) {
    throw new SecretKeyError(
      "ENCRYPTION_KEY is not set. Tenant secrets cannot be stored without it — " +
        "generate one with `openssl rand -base64 32`.",
    );
  }

  const key = Buffer.from(raw, "base64");
  if (key.toString("base64") !== raw) {
    throw new SecretKeyError(
      "ENCRYPTION_KEY is not valid base64. Generate one with `openssl rand -base64 32`.",
    );
  }
  if (key.length !== KEY_BYTES) {
    throw new SecretKeyError(
      `ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes; this one decodes to ${key.length}. ` +
        "Generate one with `openssl rand -base64 32`.",
    );
  }
  return key;
}

/**
 * Whether a value is an envelope.
 *
 * A legacy plaintext secret is not one. A value that starts with the prefix but
 * is not a readable envelope IS one — it is a broken one, and it is refused
 * rather than passed through as if it were a plaintext secret.
 */
export function isEncryptedSecret(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(ENVELOPE_PREFIX);
}

/**
 * Encrypt a secret.
 *
 * An empty secret stays empty: most tenants have no key for most providers,
 * and an envelope around nothing is noise in every row.
 */
export function encryptSecret(plaintext: string, key: Buffer = resolveEncryptionKey()): string {
  if (plaintext === "") return "";

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const payload: EnvelopePayload = {
    v: ENVELOPE_VERSION,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
  return ENVELOPE_MARKER + Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

/**
 * Decrypt a secret.
 *
 * A legacy plaintext value is returned unchanged — it is what it is, and a row
 * written before encryption existed still has to read. Anything that claims to
 * be an envelope is held to the envelope's rules: an unknown version, a
 * truncated payload, a tampered tag and a wrong key are all refused with a
 * typed error, and none of them returns a partly-decrypted value.
 */
export function decryptSecret(value: string, key: Buffer = resolveEncryptionKey()): string {
  if (value === "") return "";
  if (!isEncryptedSecret(value)) return value;

  const payload = parseEnvelope(value);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.data, "base64")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  } catch {
    throw new SecretDecryptionError(
      "The secret could not be decrypted. The envelope was written with a different key, " +
        "or it was altered.",
    );
  }
}

/**
 * Read an envelope's payload, refusing anything that is not one.
 *
 * The version is checked twice — once on the marker, once inside the payload —
 * because the payload is the part an attacker can rewrite.
 */
function parseEnvelope(value: string): EnvelopePayload {
  const afterPrefix = value.slice(ENVELOPE_PREFIX.length);
  const separator = afterPrefix.indexOf(":");
  if (separator === -1) {
    throw new SecretDecryptionError("The secret envelope is not readable.");
  }

  const versionText = afterPrefix.slice(0, separator);
  const versionMatch = /^v(\d+)$/.exec(versionText);
  if (!versionMatch) {
    throw new SecretDecryptionError("The secret envelope does not name a version.");
  }
  const version = Number(versionMatch[1]);
  if (version !== ENVELOPE_VERSION) {
    throw new SecretDecryptionError(
      `The secret envelope is version ${version}; this build reads version ${ENVELOPE_VERSION}.`,
    );
  }

  const encoded = afterPrefix.slice(separator + 1);
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    throw new SecretDecryptionError("The secret envelope is not readable.");
  }

  if (!isEnvelopePayload(payload) || payload.v !== ENVELOPE_VERSION) {
    throw new SecretDecryptionError("The secret envelope is not readable.");
  }
  return payload;
}

/** Whether a parsed payload has the three fields an envelope needs. */
function isEnvelopePayload(value: unknown): value is EnvelopePayload {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<EnvelopePayload>;
  return (
    typeof candidate.iv === "string" &&
    typeof candidate.tag === "string" &&
    typeof candidate.data === "string" &&
    Buffer.from(candidate.tag, "base64").length === TAG_BYTES
  );
}
