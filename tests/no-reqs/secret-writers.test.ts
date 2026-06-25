/**
 * Who may write a credential.
 *
 * The tenant's provider keys are encrypted at rest, and the encryption happens
 * in one place: the backend's store. That is only worth anything if it is the
 * ONLY place — a second writer that stores the credential in the clear undoes
 * the whole thing, silently, and the store's own tests would still pass.
 *
 * So the rule is stated in the source, and checked here:
 *
 *   1. every line in `backend/src` that assigns a config blob property
 *      encrypts what it assigns;
 *   2. a file outside `backend/src` may write a tenant config blob, but it may
 *      not put a credential into it — only the backend knows how to encrypt one.
 *
 * This is a source-level guard on purpose: the defect it catches is a second
 * writer, which no runtime test of the store can see.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");
const backendSrc = join(repoRoot, "backend/src");

/** Directories that hold no source of ours. */
const SKIP = new Set([
  ".git",
  ".next",
  ".ruff_cache",
  ".venv-linux",
  ".data",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "Temp",
  "Temp-new",
  "uploads",
]);

/** Every file under a directory, as repo-relative paths. */
function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      found.push(...filesUnder(full));
      continue;
    }
    found.push(relative(repoRoot, full));
  }
  return found;
}

/** The config blob properties a tenant config is made of. */
const BLOB_PROPERTY = /(settings_json|frontend_config_json)\s*:/;

/** The calls that encrypt a blob before it is stored. */
const ENCRYPTING_CALL = [
  "encryptSettingsSecrets",
  "encryptSettingsBlob",
  "encryptFrontendSecrets",
  "encryptFrontendBlob",
];

/** The credential fields of a tenant config. */
const CREDENTIAL_FIELD = /\b(API_KEYS|WCD_API_KEY|save_location_wcd_api_key)\s*[:=]\s*[^=]/;

/** The lines of a file, with the one that follows each of them. */
function linesWithNext(source: string): string[] {
  const lines = source.split("\n");
  return lines.map((line, index) => `${line}\n${lines[index + 1] ?? ""}`);
}

/** A comment says what the code does; it does not do it. */
function isComment(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

/**
 * A test fixture builds the plaintext blob on purpose — that is how the
 * migration and the round-trip are exercised. Only shipped code can leak a
 * credential into the database, so the tests are not judged by this rule.
 */
function isTestFile(file: string): boolean {
  return file.includes("/tests/") || file.startsWith("tests/");
}

describe("the backend's own writers", () => {
  it("encrypts every config blob it writes", () => {
    const offenders: string[] = [];

    for (const file of filesUnder(backendSrc)) {
      const source = readFileSync(join(repoRoot, file), "utf8");
      linesWithNext(source).forEach((window, index) => {
        const line = window.split("\n")[0] ?? "";
        if (!BLOB_PROPERTY.test(line)) return;
        if (isComment(line)) return;
        if (ENCRYPTING_CALL.some((call) => window.includes(call))) return;
        offenders.push(`${file}:${index + 1}`);
      });
    }

    expect(offenders).toEqual([]);
  });
});

describe("the writers outside the backend", () => {
  it("never puts a credential into a stored config", () => {
    const offenders: string[] = [];

    for (const file of filesUnder(repoRoot)) {
      if (file.startsWith("backend/src/")) continue;
      if (isTestFile(file)) continue;
      if (!/\.(ts|tsx|mjs|js|py|sh)$/.test(file)) continue;

      const source = readFileSync(join(repoRoot, file), "utf8");
      // A file that does not write a tenant config blob cannot store a
      // credential in one. It may still hold one in memory — the settings
      // screen does — and hand it to the backend over HTTP.
      if (!BLOB_PROPERTY.test(source)) continue;

      source.split("\n").forEach((line, index) => {
        if (isComment(line)) return;
        if (!CREDENTIAL_FIELD.test(line)) return;
        offenders.push(`${file}:${index + 1}`);
      });
    }

    expect(offenders).toEqual([]);
  });
});
