/**
 * The operator tool that sets a provider key on every stored tenant config.
 *
 * The tool used to patch Weaviate directly, which stored the key in the clear
 * and undid the encryption every other credential in the deployment relies on.
 * It now goes through the backend's own config API, so the backend — the only
 * thing that knows how to encrypt — does the writing.
 *
 * These tests pin the three properties that make that safe:
 *
 *   1. the tool never writes a config blob to Weaviate;
 *   2. it hands the backend a COMPLETE config, so the backend can encrypt the
 *      new key and restore the ones the browser never sees;
 *   3. it reads the stored row back and fails when the key is still in the
 *      clear — a backend that does not encrypt must not be reported as success.
 *
 * The backend here is a fake that behaves like the real one: it masks the
 * credentials on the way out, restores a mask on the way in, and encrypts what
 * it stores. The point of the fake is that the tool's contract is checked
 * against a backend that behaves like the backend.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");
const toolPath = resolve(repoRoot, "tools/enviria/set-tenant-api-key.mjs");

/** The secret the operator types on stdin. */
const SECRET = "sk-brand-new-key";
/** The credential the row already held. */
const EXISTING = "sk-existing-value";

interface ConfigRow {
  uuid: string;
  user_id: string;
  tenant_id: string;
  config_name: string;
  is_default: boolean;
  settings: Record<string, unknown>;
}

interface RecordedRequest {
  method: string;
  path: string;
  body: string;
}

let rows: ConfigRow[] = [];
let storedBlobs = new Map<string, string>();
/** The config ids the fake backend's tenant resolution reaches. */
let reachable = new Set<string>();
/** Whether the fake backend encrypts what it stores. */
let encryptOnWrite = true;
let requests: RecordedRequest[] = [];
let server: ReturnType<typeof Bun.serve> | null = null;
let baseUrl = "";

/** The mask the backend shows for a credential it holds. */
function maskValue(value: string): string {
  if (!value) return value;
  return value.length > 8 ? `****${value.slice(-4)}` : "****";
}

/** The masked settings the backend returns on a read. */
function maskSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const apiKeys: Record<string, string> = {};
  for (const [name, value] of Object.entries((settings.API_KEYS ?? {}) as Record<string, string>)) {
    apiKeys[name] = maskValue(value);
  }
  return { ...settings, API_KEYS: apiKeys };
}

/**
 * The backend's rule: a masked credential arriving from a client means "the
 * user did not change this", so the stored one is put back.
 */
function restoreMasked(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const incomingKeys = (incoming.API_KEYS ?? {}) as Record<string, string>;
  const storedKeys = (stored.API_KEYS ?? {}) as Record<string, string>;
  const restored: Record<string, string> = { ...incomingKeys };
  for (const [name, value] of Object.entries(incomingKeys)) {
    if (!value.startsWith("****")) continue;
    restored[name] = storedKeys[name] ?? "";
  }
  return { ...incoming, API_KEYS: restored };
}

/** What the real backend stores: the credentials are no longer readable. */
function encryptStub(settings: Record<string, unknown>): Record<string, unknown> {
  const apiKeys: Record<string, string> = {};
  for (const [name, value] of Object.entries((settings.API_KEYS ?? {}) as Record<string, string>)) {
    apiKeys[name] = `enc:v1:stub-${String(value).length}`;
  }
  return { ...settings, API_KEYS: apiKeys };
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const body = req.method === "GET" ? "" : await req.text();
  requests.push({ method: req.method, path: url.pathname, body });

  // ── Weaviate ─────────────────────────────────────────────────────────────
  if (url.pathname === "/v1/graphql") {
    const payload = JSON.parse(body) as { query: string; variables?: Record<string, string> };
    const uuid = payload.variables?.uuid;
    if (uuid) {
      return Response.json({
        data: { Get: { TenantConfig: [{ settings_json: storedBlobs.get(uuid) ?? "" }] } },
      });
    }
    return Response.json({
      data: {
        Get: {
          TenantConfig: rows.map((row) => ({
            uuid: row.uuid,
            user_id: row.user_id,
            tenant_id: row.tenant_id,
            config_name: row.config_name,
            is_default: row.is_default,
          })),
        },
      },
    });
  }

  // ── The backend's config API ─────────────────────────────────────────────
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "user" && parts[1] === "config") {
    const userId = parts[2] ?? "";
    const tail = parts[3] ?? "";

    if (tail === "list") {
      const configs = rows
        .filter((row) => row.user_id === userId && reachable.has(row.uuid))
        .map((row) => ({
          config_id: row.uuid,
          name: row.config_name,
          default: row.is_default,
          last_update_time: "",
        }));
      return Response.json({ success: true, error: "", configs, warnings: [] });
    }

    const row = rows.find((candidate) => candidate.uuid === tail && candidate.user_id === userId);
    if (!row) {
      return Response.json({ success: false, error: "Config not found" }, { status: 404 });
    }

    if (req.method === "GET") {
      return Response.json({
        success: true,
        error: "",
        config: {
          id: row.uuid,
          name: row.config_name,
          style: "Informative, polite and friendly.",
          agent_description: "",
          end_goal: "",
          branch_initialisation: "one_branch",
          settings: maskSettings(row.settings),
        },
        frontend_config: {},
        warnings: [],
      });
    }

    if (req.method === "POST") {
      const payload = JSON.parse(body) as {
        name?: string;
        config?: { settings?: Record<string, unknown> };
        default?: boolean;
      };
      const incoming = payload.config?.settings ?? {};
      const stored = restoreMasked(incoming, row.settings);
      row.settings = { ...row.settings, ...stored };
      if (typeof payload.default === "boolean") row.is_default = payload.default;
      storedBlobs.set(
        row.uuid,
        JSON.stringify(encryptOnWrite ? encryptStub(row.settings) : row.settings),
      );
      return Response.json({
        success: true,
        error: "",
        config: { ...payload.config, settings: maskSettings(row.settings) },
        frontend_config: {},
        warnings: [],
      });
    }
  }

  return new Response("not found", { status: 404 });
}

beforeEach(() => {
  rows = [
    {
      uuid: "cfg-1",
      user_id: "user-1",
      tenant_id: "tenant-1",
      config_name: "Default Configuration",
      is_default: true,
      settings: { API_KEYS: { existing: EXISTING }, BASE_MODEL: "qwen" },
    },
  ];
  storedBlobs = new Map();
  reachable = new Set(["cfg-1"]);
  encryptOnWrite = true;
  requests = [];
  server = Bun.serve({ port: 0, fetch: handler });
  baseUrl = `http://localhost:${server.port}`;
});

afterEach(() => {
  void server?.stop(true);
  server = null;
});

interface ToolRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the tool with the given keys on stdin. */
async function runTool(keys: Record<string, string>): Promise<ToolRun> {
  const proc = Bun.spawn([process.execPath, toolPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, WEAVIATE_URL: baseUrl, BACKEND_URL: baseUrl },
  });
  void proc.stdin.write(JSON.stringify(keys));
  void proc.stdin.end();
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

/** The requests the tool sent to the backend's config API. */
function configWrites(): RecordedRequest[] {
  return requests.filter(
    (request) => request.method === "POST" && request.path.startsWith("/user/"),
  );
}

/** The requests the tool sent to Weaviate. */
function weaviateCalls(): RecordedRequest[] {
  return requests.filter((request) => request.path.startsWith("/v1/"));
}

describe("the operator tool that sets a provider key", () => {
  it("writes the config through the backend, not through Weaviate", async () => {
    await runTool({ arcanode_api_key: SECRET });

    const writes = configWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe("/user/config/user-1/cfg-1");

    // Every Weaviate call is a read: no blob is written behind the backend's back.
    for (const call of weaviateCalls()) {
      expect(call.path).toBe("/v1/graphql");
      expect(call.body).not.toContain(SECRET);
    }
    expect(weaviateCalls().some((call) => call.path.includes("/v1/objects"))).toBe(false);
  });

  it("hands the backend the new key AND the credential it already held", async () => {
    await runTool({ arcanode_api_key: SECRET });

    const payload = JSON.parse(configWrites()[0]?.body ?? "{}") as {
      config?: { settings?: { API_KEYS?: Record<string, string> } };
      default?: boolean;
    };
    const apiKeys = payload.config?.settings?.API_KEYS ?? {};

    expect(apiKeys.arcanode_api_key).toBe(SECRET);
    // The credential the browser never sees comes back as a mask; the backend
    // puts the stored one back, so the tool must not invent a new one.
    expect(apiKeys.existing).toBe("****alue");
    expect(payload.default).toBe(true);
  });

  it("reports success only when the key is not readable at rest", async () => {
    const run = await runTool({ arcanode_api_key: SECRET });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("encrypted at rest");
  });

  it("fails when the backend stored the key in the clear", async () => {
    encryptOnWrite = false;

    const run = await runTool({ arcanode_api_key: SECRET });

    expect(run.code).not.toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain("in the clear");
  });

  it("skips a config the user's own tenant does not reach", async () => {
    reachable = new Set();

    const run = await runTool({ arcanode_api_key: SECRET });

    expect(configWrites()).toHaveLength(0);
    expect(`${run.stdout}${run.stderr}`).toContain("skipped");
    expect(run.code).not.toBe(0);
  });

  it("refuses to run without a key on stdin", async () => {
    const run = await runTool({});

    expect(run.code).not.toBe(0);
    expect(configWrites()).toHaveLength(0);
  });
});
