/**
 * The deployment defaults must not carry the deployment's credentials.
 *
 * `POST /api/default_config` answers with `defaultBackendConfig()` and
 * `defaultFrontendConfig()`, and both read `WCD_API_KEY` straight out of the
 * environment. The route has no gate, so the Weaviate key of the whole
 * deployment was readable by anyone who could reach it — the one credential
 * that is not a tenant's to lose.
 *
 * The config read/write routes beside it already mask on the way out through
 * `config-redaction.ts`. This is the same rule applied to the same shapes; the
 * test names the env var so a default that stops reading it cannot pass by
 * accident.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createBase } from "../../src/app/base";
import { createApiDeploymentRoutes } from "../../src/presentation/routes/api/deployment";
import type {
  CollectionLifecyclePort,
  CollectionMetadataPort,
} from "../../src/presentation/routes/route-deps";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { MASK_PREFIX } from "../../src/domain/config/secret-fields";

const SECRET = "default-config-redaction-secret-32-x";
const DEPLOYMENT_KEY = "wcd-deployment-key-0123456789abcd";

/**
 * The data layer this route never reaches.
 *
 * The factory also mounts a collection delete, which is not under test here;
 * the defaults route reads the environment and the runtime only. An empty
 * double means a future handler that does reach the data layer fails loudly
 * instead of quietly talking to a real cluster.
 */
const NO_DATA_LAYER = {} as CollectionMetadataPort & CollectionLifecyclePort;

interface DefaultsBody {
  processing_mode?: string;
  weaviate?: { host?: string };
  backend_config?: { settings?: Record<string, unknown> };
  frontend_config?: Record<string, unknown>;
  available_models?: unknown;
}

async function postDefaults(body: unknown = {}): Promise<{ status: number; text: string }> {
  const app = createApiDeploymentRoutes(
    createBase(SECRET),
    NO_DATA_LAYER,
    new RuntimeState(),
  );
  const response = await app.handle(
    new Request("http://test.local/api/default_config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, text: await response.text() };
}

const ENV_KEYS = ["WCD_API_KEY", "WEAVIATE_API_KEY"] as const;
const envSnapshot = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

beforeEach(() => {
  process.env.WCD_API_KEY = DEPLOYMENT_KEY;
  delete process.env.WEAVIATE_API_KEY;
});

afterEach(() => {
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("POST /api/default_config — the credentials it reports", () => {
  it("masks the deployment key in the backend settings", async () => {
    const { status, text } = await postDefaults();
    expect(status).toBe(200);

    const body = JSON.parse(text) as DefaultsBody;
    expect(body.backend_config?.settings?.WCD_API_KEY).toBe(`${MASK_PREFIX}abcd`);
  });

  it("masks the deployment key in the frontend save location", async () => {
    const { text } = await postDefaults();

    const body = JSON.parse(text) as DefaultsBody;
    expect(body.frontend_config?.save_location_wcd_api_key).toBe(`${MASK_PREFIX}abcd`);
  });

  it("carries the credential nowhere in the body", async () => {
    const { text } = await postDefaults();

    expect(text).not.toContain(DEPLOYMENT_KEY);
  });

  it("still reports the defaults a caller imports", async () => {
    const { text } = await postDefaults({ processing_mode: "local" });

    const body = JSON.parse(text) as DefaultsBody;
    // The override merge is the route's contract with the importer; masking
    // must not cost it the non-secret half of the answer.
    expect(body.processing_mode).toBe("local");
    expect(body.weaviate?.host).toBeTruthy();
    expect(body.available_models).toBeTruthy();
    expect(body.frontend_config?.save_trees_to_weaviate).toBe(true);
  });

  it("reports an unset credential as empty, not as a mask", async () => {
    delete process.env.WCD_API_KEY;

    const { text } = await postDefaults();

    const body = JSON.parse(text) as DefaultsBody;
    expect(body.backend_config?.settings?.WCD_API_KEY).toBe("");
    expect(body.frontend_config?.save_location_wcd_api_key).toBe("");
  });
});