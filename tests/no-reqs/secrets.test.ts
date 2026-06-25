/**
 * The secret envelope — how a tenant's provider key is stored.
 *
 * Four properties are load-bearing and each has a test here:
 *
 *   - a secret survives a round trip;
 *   - a tampered envelope, a wrong key and a truncated envelope are all
 *     REFUSED, with a typed error, and never with a partly-decrypted value;
 *   - a legacy plaintext value passes through unchanged, so a row written
 *     before encryption existed still reads;
 *   - the key comes from the environment and is checked before it is used.
 *
 * The tamper test rewrites the authentication tag and leaves the ciphertext
 * alone. Tampering anywhere in the base64 blob would also fail, but it would
 * fail in the JSON parser — which proves the parser works, not that the
 * authentication tag does.
 */
import { describe, expect, it } from "bun:test";
import {
  SecretDecryptionError,
  SecretKeyError,
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  resolveEncryptionKey,
} from "../../src/infrastructure/crypto/secrets";

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);

interface EnvelopeParts {
  v: number;
  iv: string;
  tag: string;
  data: string;
}

function envelopeParts(envelope: string): EnvelopeParts {
  const payload = envelope.slice("enc:v1:".length);
  return JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as EnvelopeParts;
}

function rebuild(parts: EnvelopeParts): string {
  return "enc:v1:" + Buffer.from(JSON.stringify(parts)).toString("base64");
}

describe("the secret envelope", () => {
  it("a secret survives a round trip", () => {
    const envelope = encryptSecret("sk-live-abc123", KEY);

    expect(envelope).not.toContain("sk-live-abc123");
    expect(isEncryptedSecret(envelope)).toBe(true);
    expect(decryptSecret(envelope, KEY)).toBe("sk-live-abc123");
  });

  it("two encryptions of the same secret differ", () => {
    // A fixed IV would make the envelope a deterministic function of the
    // plaintext, and two tenants with the same key would store the same bytes.
    expect(encryptSecret("sk-live-abc123", KEY)).not.toBe(encryptSecret("sk-live-abc123", KEY));
  });

  it("an empty secret stays empty", () => {
    expect(encryptSecret("", KEY)).toBe("");
    expect(decryptSecret("", KEY)).toBe("");
  });

  it("a tampered tag is refused", () => {
    const parts = envelopeParts(encryptSecret("sk-live-abc123", KEY));
    const tag = Buffer.from(parts.tag, "base64");
    tag[0] = (tag[0] ?? 0) ^ 0xff;
    parts.tag = tag.toString("base64");

    expect(() => decryptSecret(rebuild(parts), KEY)).toThrow(SecretDecryptionError);
  });

  it("a wrong key is refused", () => {
    const envelope = encryptSecret("sk-live-abc123", KEY);

    expect(() => decryptSecret(envelope, OTHER_KEY)).toThrow(SecretDecryptionError);
  });

  it("a truncated envelope is refused", () => {
    const envelope = encryptSecret("sk-live-abc123", KEY);

    expect(() => decryptSecret(envelope.slice(0, envelope.length - 12), KEY)).toThrow(
      SecretDecryptionError,
    );
  });

  it("an envelope from another version is refused", () => {
    const envelope = encryptSecret("sk-live-abc123", KEY);

    expect(() => decryptSecret(envelope.replace("enc:v1:", "enc:v2:"), KEY)).toThrow(
      SecretDecryptionError,
    );
  });

  it("a legacy plaintext value passes through unchanged", () => {
    // A row written before encryption existed holds the secret in the clear.
    // Reading it must not fail — it must simply be what it is.
    expect(isEncryptedSecret("sk-plain-legacy")).toBe(false);
    expect(decryptSecret("sk-plain-legacy", KEY)).toBe("sk-plain-legacy");
  });
});

describe("the encryption key", () => {
  it("is read from the environment", () => {
    const key = resolveEncryptionKey({ ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64") });

    expect(key).toHaveLength(32);
  });

  it("is refused when it is not set", () => {
    expect(() => resolveEncryptionKey({})).toThrow(SecretKeyError);
  });

  it("is refused when it is not 32 bytes", () => {
    expect(() => resolveEncryptionKey({ ENCRYPTION_KEY: "aGVsbG8=" })).toThrow(/32 bytes/);
  });

  it("is refused when it is not base64", () => {
    expect(() => resolveEncryptionKey({ ENCRYPTION_KEY: "not a key at all" })).toThrow(/base64/);
  });

  it("is what the process environment holds", () => {
    // The preload gives every test a key; the resolver must find it there.
    expect(resolveEncryptionKey()).toHaveLength(32);
  });
});
