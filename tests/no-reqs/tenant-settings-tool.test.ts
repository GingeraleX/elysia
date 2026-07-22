/**
 * The operator tool that merges a settings patch into every tenant config.
 *
 * The tool copies the stored blob verbatim and applies the patch on top, so the
 * credentials in the blob survive the write. That is only true for a patch that
 * carries no credential of its own: a patch with an `API_KEYS` entry would put
 * a plaintext key into the blob and undo the encryption of every other
 * credential in the deployment.
 *
 * So the tool refuses such a patch outright, and these tests pin that refusal
 * as well as the promise it makes about the credentials it does not touch.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { startBlobToolFake, type BlobToolFake } from "../support/blob-tool-fake";

const repoRoot = resolve(import.meta.dir, "../../..");
const toolPath = resolve(repoRoot, "tools/enviria/set-tenant-settings.mjs");

/** The credential the row holds, encrypted — the tool must never touch it. */
const ENCRYPTED = "enc:v1:8m5pQ2vZk9xT1cR4dW7yH3nL6bA0sF2gJ5kN8pQ=";

const ENCRYPTED_ERP = {
  connections: [
    { id: "demo", credentials: [{ id: "sales", apiKey: ENCRYPTED, userIds: ["member"] }] },
  ],
  defaultConnectionId: "demo",
};

let fake: BlobToolFake;

beforeEach(() => {
  fake = startBlobToolFake([
    {
      id: "row-1",
      tenant_id: "tenant-1",
      settings_json: JSON.stringify({
        API_KEYS: { arcanode: ENCRYPTED },
        ERP: ENCRYPTED_ERP,
        BASE_MODEL: "qwen",
      }),
    },
  ]);
});

afterEach(() => {
  fake.stop();
});

/** Run the tool with the given settings patch on stdin. */
async function runTool(patch: Record<string, unknown>) {
  const proc = Bun.spawn([process.execPath, toolPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, WEAVIATE_URL: fake.url },
  });
  void proc.stdin.write(JSON.stringify(patch));
  void proc.stdin.end();
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr, output: `${stdout}${stderr}` };
}

/** The settings the tool wrote. */
function writtenSettings(): {
  API_KEYS?: Record<string, string>;
  ERP?: typeof ENCRYPTED_ERP;
  STACK_MODE?: string;
} {
  const body = JSON.parse(fake.writes()[0]?.body ?? "{}") as {
    properties?: { settings_json?: string };
  };
  return JSON.parse(body.properties?.settings_json ?? "{}");
}

describe("the operator tool that merges a settings patch", () => {
  it("refuses a patch that carries a credential", async () => {
    const run = await runTool({ API_KEYS: { arcanode: "sk-plaintext" } });

    expect(run.code).not.toBe(0);
    expect(run.output).toContain("API_KEYS");
    expect(fake.writes()).toHaveLength(0);
  });

  it("refuses a patch that carries the Weaviate key", async () => {
    const run = await runTool({ WCD_API_KEY: "sk-plaintext" });

    expect(run.code).not.toBe(0);
    expect(run.output).toContain("WCD_API_KEY");
    expect(fake.writes()).toHaveLength(0);
  });

  it("refuses a patch that carries the frontend credential", async () => {
    const run = await runTool({ save_location_wcd_api_key: "sk-plaintext" });

    expect(run.code).not.toBe(0);
    expect(run.output).toContain("save_location_wcd_api_key");
    expect(fake.writes()).toHaveLength(0);
  });

  it("refuses ERP settings without writing or echoing nested API keys", async () => {
    const key = crypto.randomUUID();
    const run = await runTool({
      ERP: {
        defaultConnectionId: "demo",
        connections: [{ id: "demo", credentials: [{ id: "sales", apiKey: key }] }],
      },
    });

    expect(run.code).not.toBe(0);
    expect(run.output).toContain("ERP");
    expect(run.output).not.toContain(key);
    expect(fake.requests).toHaveLength(0);
  });

  it.each([null, {}, { connections: [], defaultConnectionId: "" }])(
    "does not let a bulk patch erase tenant-specific ERP configuration: %j",
    async (ERP) => {
      const run = await runTool({ ERP });
      expect(run.code).not.toBe(0);
      expect(fake.writes()).toHaveLength(0);
    },
  );

  it("keeps the encrypted credential when it merges a harmless setting", async () => {
    const run = await runTool({ STACK_MODE: "big_brain" });

    expect(run.code).toBe(0);
    expect(fake.writes()).toHaveLength(1);

    const settings = writtenSettings();
    expect(settings.STACK_MODE).toBe("big_brain");
    expect(settings.API_KEYS?.arcanode).toBe(ENCRYPTED);
    expect(settings.ERP).toEqual(ENCRYPTED_ERP);
  });
});
