/**
 * The config read route reports the endpoint that is actually in force.
 *
 * The settings panel has to show what the backend calls, not what the tenant
 * typed. A tenant that configured nothing sees the environment's endpoint, and
 * an empty field next to a working model is exactly the silent substitution
 * this report makes visible.
 *
 * The route is mounted alone, the way the registry mounts it, and the data
 * layer is stubbed at the three methods the read path uses. The caller is a
 * member of the tenant whose settings are planted: the route resolves the
 * tenant from the credential, so an anonymous read would report the defaults
 * instead of the config under test.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import Elysia from "elysia";
import { createUserConfigReadRoutes } from "../../src/presentation/routes/user-config/read";
import { WeaviateService } from "../../src/infrastructure/weaviate/service";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import { LOCAL_CONFIG } from "../../src/domain/inference/model-registry";
import { MEMBER_HEADERS, memberOf } from "../support/config-caller";

/** The environment the backend reads when the tenant configured nothing. */
const ENV_KEYS = ["LOCAL_MODEL_API_BASE", "LOCAL_API_KEY"] as const;
const envSnapshot = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

interface EndpointReport {
  base: string;
  url: string;
  source: string;
  key_source: string;
}

interface ConfigBody {
  local_endpoint?: EndpointReport;
}

/** Reads the current config, with the tenant's settings behind it. */
async function readCurrentConfig(settings: Record<string, unknown>): Promise<ConfigBody> {
  const service = new WeaviateService("http://weaviate.test:8080");
  spyOn(service, "getUserTenants").mockResolvedValue([{ tenant_id: "tenant-1" }]);
  spyOn(service, "getTenantConfigs").mockResolvedValue([{ uuid: "config-1", is_default: true }]);
  const stored = {
    backend: defaultBackendConfig("config-1", {
      settings: { ...defaultBackendConfig("config-1").settings, ...settings },
    }),
    frontend: defaultFrontendConfig(),
  };
  spyOn(service, "getTenantConfigFor").mockResolvedValue(stored);

  const app = new Elysia();
  createUserConfigReadRoutes(app as never, service, new RuntimeState(), memberOf("tenant-1"));
  const response = await app.handle(
    new Request("http://local/user/config/user-1", { headers: MEMBER_HEADERS }),
  );

  return (await response.json()) as ConfigBody;
}

/**
 * The settings of a tenant that never chose an endpoint.
 *
 * `null` is what the wire says for "no value", and it is what the account this
 * was reported against stores — so the backend has to fall back to the
 * environment rather than pretend the tenant configured something.
 */
const NO_ENDPOINT = { LOCAL_MODEL_API_BASE: null, MODEL_API_BASE: null };

beforeEach(() => {
  delete process.env.LOCAL_MODEL_API_BASE;
  delete process.env.LOCAL_API_KEY;
});

afterEach(() => {
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("the endpoint the read route reports", () => {
  it("names the tenant's own endpoint when the tenant configured one", async () => {
    const body = await readCurrentConfig({ LOCAL_MODEL_API_BASE: "http://gpu:9000/v1" });

    expect(body.local_endpoint?.base).toBe("http://gpu:9000/v1");
    expect(body.local_endpoint?.url).toBe("http://gpu:9000/v1/chat/completions");
    expect(body.local_endpoint?.source).toBe("settings");
  });

  it("names the environment's endpoint when the tenant configured none", async () => {
    process.env.LOCAL_MODEL_API_BASE = "http://env:1/v1";

    const body = await readCurrentConfig(NO_ENDPOINT);

    expect(body.local_endpoint?.base).toBe("http://env:1/v1");
    expect(body.local_endpoint?.source).toBe("environment");
  });

  it("names the built-in default when neither the tenant nor the environment did", async () => {
    const body = await readCurrentConfig(NO_ENDPOINT);

    expect(body.local_endpoint?.base).toBe(LOCAL_CONFIG.MODEL_API_BASE);
    expect(body.local_endpoint?.source).toBe("default");
  });

  it("says where the credential came from without reporting the credential", async () => {
    process.env.LOCAL_API_KEY = "env-key";

    const body = await readCurrentConfig({ LOCAL_MODEL_API_BASE: "http://gpu:9000/v1" });

    expect(body.local_endpoint?.key_source).toBe("environment");
    expect(JSON.stringify(body)).not.toContain("env-key");
  });
});
