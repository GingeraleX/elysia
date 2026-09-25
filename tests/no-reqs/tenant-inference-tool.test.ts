/**
 * The operator tool that brings the stored tenant configs in line with the
 * deployed inference defaults.
 *
 * The tool rewrites the stored settings blob, so the one thing it must not do
 * is damage a credential: the blob holds them encrypted, and a tool that
 * rebuilt the blob from the defaults would put them back in the clear. Copying
 * the blob and changing only the inference fields keeps them encrypted.
 *
 * That is what these tests pin.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { startBlobToolFake, type BlobToolFake } from "../support/blob-tool-fake";

const repoRoot = resolve(import.meta.dir, "../../..");
const toolPath = resolve(repoRoot, "tools/enviria/fix-tenant-inference.mjs");

/** The credential the row holds, encrypted — the tool must never touch it. */
const ENCRYPTED = "enc:v1:8m5pQ2vZk9xT1cR4dW7yH3nL6bA0sF2gJ5kN8pQ=";

let fake: BlobToolFake;

beforeEach(() => {
  fake = startBlobToolFake([
    {
      id: "row-1",
      tenant_id: "tenant-1",
      settings_json: JSON.stringify({
        API_KEYS: { arcanode: ENCRYPTED },
        WCD_API_KEY: "enc:v1:Qm9ndXNVa2lYeW9uRXBhY2tlZEtleTAwMDA=",
        PROCESSING_MODE: "local",
      }),
    },
  ]);
});

afterEach(() => {
  fake.stop();
});

/** Run the tool against the fake. */
async function runTool() {
  const proc = Bun.spawn([process.execPath, toolPath], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, WEAVIATE_URL: fake.url },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr, output: `${stdout}${stderr}` };
}

/** The settings the tool wrote. */
function writtenSettings(): Record<string, unknown> {
  const body = JSON.parse(fake.writes()[0]?.body ?? "{}") as {
    properties?: { settings_json?: string };
  };
  return JSON.parse(body.properties?.settings_json ?? "{}");
}

describe("the operator tool that rewrites the inference fields", () => {
  it("rewrites the inference fields", async () => {
    const run = await runTool();

    expect(run.code).toBe(0);
    expect(fake.writes()).toHaveLength(1);

    const settings = writtenSettings();
    expect(settings.PROCESSING_MODE).toBe("cloud");
    expect(settings.CLOUD_BASE_PROVIDER).toBe("arcanode");
  });

  it("keeps the credentials in the blob encrypted", async () => {
    await runTool();

    const settings = writtenSettings();
    const apiKeys = settings.API_KEYS as Record<string, string>;
    expect(apiKeys.arcanode).toBe(ENCRYPTED);
    expect(settings.WCD_API_KEY).toBe("enc:v1:Qm9ndXNVa2lYeW9uRXBhY2tlZEtleTAwMDA=");
  });
});
