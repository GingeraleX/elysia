/**
 * What a response may not carry.
 *
 * A tenant's credentials are the backend's business: it has to be able to call
 * the provider with them, so it decrypts them on the way in. It has no reason
 * to hand them back out. A response that carries a provider key in the clear
 * hands a working credential to anybody who can reach the route — and the
 * config routes are addressed by a `user_id` in the path.
 *
 * So the credentials are masked on the way out, and the mask is a protocol:
 * the settings screen sends it back unchanged, and the write path restores the
 * stored credential behind it.
 *
 * These tests pin the rule at the boundary where it matters — the routes —
 * and at the helper they all share.
 */
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import Elysia from "elysia";
import { createUserConfigReadRoutes } from "../../src/presentation/routes/user-config/read";
import { createUserConfigWriteRoutes } from "../../src/presentation/routes/user-config/write";
import createTreeConfigRoutes, {
  createTreeConfigStore,
} from "../../src/presentation/routes/tree-config";
import { WeaviateService } from "../../src/infrastructure/weaviate/service";
import { RuntimeState } from "../../src/infrastructure/inference/runtime/runtime-state";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { FrontendConfig, Settings } from "../../src/domain/config/defaults";
import { MEMBER_HEADERS, memberOf } from "../support/config-caller";

/** The credential the tests plant in the tenant's settings. */
const PROVIDER_KEY = "sk-provider-secret-value";
/** The credential the deployment itself holds. */
const DEPLOYMENT_KEY = "deployment-weaviate-secret";

interface ConfigBody {
  config?: { settings?: Partial<Settings> } | null;
  frontend_config?: Partial<FrontendConfig> | null;
}

/** The settings of a tenant that has stored a provider key. */
function tenantSettings(): Settings {
  return {
    ...defaultBackendConfig("config-1").settings,
    API_KEYS: { gemini_api_key: PROVIDER_KEY },
    WCD_API_KEY: DEPLOYMENT_KEY,
  };
}

/** A service whose tenant holds the planted credentials. */
function serviceWithCredentials(): WeaviateService {
  const service = new WeaviateService("http://weaviate.test:8080");
  const stored = {
    backend: defaultBackendConfig("config-1", { settings: tenantSettings() }),
    frontend: defaultFrontendConfig({ save_location_wcd_api_key: DEPLOYMENT_KEY }),
  };
  spyOn(service, "getUserTenants").mockResolvedValue([{ tenant_id: "tenant-1" }]);
  spyOn(service, "getTenantConfigs").mockResolvedValue([{ uuid: "config-1", is_default: true }]);
  spyOn(service, "getTenantConfig").mockResolvedValue(stored);
  spyOn(service, "getTenantConfigFor").mockResolvedValue(stored);
  spyOn(service, "saveTenantConfig").mockResolvedValue({ id: "config-1" });
  spyOn(service, "clearDefaultConfigs").mockResolvedValue(undefined);
  return service;
}

/** Mount the read routes alone and call one of them as the tenant's member. */
async function read(
  path: string,
  service: WeaviateService,
  headers: Record<string, string> = MEMBER_HEADERS,
): Promise<ConfigBody> {
  const app = new Elysia();
  createUserConfigReadRoutes(app as never, service, new RuntimeState(), memberOf("tenant-1"));
  const response = await app.handle(new Request(`http://local${path}`, { headers }));
  return (await response.json()) as ConfigBody;
}

/** Mount the write routes alone and save a config as the tenant's member. */
async function save(service: WeaviateService): Promise<ConfigBody> {
  const app = new Elysia();
  createUserConfigWriteRoutes(app as never, service, new RuntimeState(), memberOf("tenant-1"));
  const response = await app.handle(
    new Request("http://local/user/config/user-1/config-1", {
      method: "POST",
      headers: { "content-type": "application/json", ...MEMBER_HEADERS },
      body: JSON.stringify({ name: "Config", config: { settings: tenantSettings() } }),
    }),
  );
  return (await response.json()) as ConfigBody;
}

/** Mount the tree-config routes alone and read the conversation's config. */
async function treeConfig(service: WeaviateService): Promise<ConfigBody> {
  const app = new Elysia();
  createTreeConfigRoutes(app as never, service, createTreeConfigStore());
  const response = await app.handle(new Request("http://local/tree/config/user-1/conv-1"));
  return (await response.json()) as ConfigBody;
}

beforeEach(() => {
  delete process.env.WCD_API_KEY;
  delete process.env.WEAVIATE_API_KEY;
});

describe("the credentials a response may not carry", () => {
  it("masks the provider keys of a settings object", async () => {
    const body = await read("/user/config/user-1", serviceWithCredentials());

    const apiKeys = body.config?.settings?.API_KEYS ?? {};
    expect(apiKeys.gemini_api_key).toBeDefined();
    expect(apiKeys.gemini_api_key).not.toBe(PROVIDER_KEY);
    expect(String(apiKeys.gemini_api_key)).toContain("****");
  });

  it("masks the Weaviate key of a settings object", async () => {
    const body = await read("/user/config/user-1", serviceWithCredentials());

    expect(body.config?.settings?.WCD_API_KEY).not.toBe(DEPLOYMENT_KEY);
    expect(String(body.config?.settings?.WCD_API_KEY)).toContain("****");
  });

  it("masks the Weaviate key of a frontend config", async () => {
    const body = await read("/user/config/user-1", serviceWithCredentials());

    expect(body.frontend_config?.save_location_wcd_api_key).not.toBe(DEPLOYMENT_KEY);
    expect(String(body.frontend_config?.save_location_wcd_api_key)).toContain("****");
  });

  it("leaves the rest of the settings alone", async () => {
    const body = await read("/user/config/user-1", serviceWithCredentials());

    expect(body.config?.settings?.BASE_MODEL).toBe(
      defaultBackendConfig("config-1").settings.BASE_MODEL,
    );
  });

  it("never puts the credential in the response body at all", async () => {
    const body = await read("/user/config/user-1", serviceWithCredentials());

    expect(JSON.stringify(body)).not.toContain(PROVIDER_KEY);
    expect(JSON.stringify(body)).not.toContain(DEPLOYMENT_KEY);
  });
});

describe("the config read routes", () => {
  it("keeps the credential out of the single-config route", async () => {
    const body = await read("/user/config/user-1/config-1", serviceWithCredentials());

    expect(body.config?.settings).toBeDefined();
    expect(JSON.stringify(body)).not.toContain(PROVIDER_KEY);
    expect(JSON.stringify(body)).not.toContain(DEPLOYMENT_KEY);
  });

  it("keeps the credential out of the load route", async () => {
    const body = await read("/user/config/user-1/config-1/load", serviceWithCredentials());

    expect(JSON.stringify(body)).not.toContain(PROVIDER_KEY);
    expect(JSON.stringify(body)).not.toContain(DEPLOYMENT_KEY);
  });

  it("keeps the deployment's own credential out of the guest fallback", async () => {
    process.env.WCD_API_KEY = DEPLOYMENT_KEY;
    const service = new WeaviateService("http://weaviate.test:8080");

    // No credential and no showcase tenant: the caller resolves to no tenant at
    // all, so the route answers with the built-in defaults.
    const body = await read("/user/config/guest-fingerprint", service, {});

    expect(body.config).toBeDefined();
    expect(JSON.stringify(body)).not.toContain(DEPLOYMENT_KEY);
  });
});

describe("the config write route", () => {
  it("keeps the credential out of the saved config it returns", async () => {
    const body = await save(serviceWithCredentials());

    // The save has to have happened: a refusal carries no credential either.
    expect(body.config?.settings).toBeDefined();
    expect(JSON.stringify(body)).not.toContain(PROVIDER_KEY);
    expect(JSON.stringify(body)).not.toContain(DEPLOYMENT_KEY);
  });
});

describe("the tree config route", () => {
  it("keeps the credential out of the config it returns", async () => {
    const body = await treeConfig(serviceWithCredentials());

    expect(JSON.stringify(body)).not.toContain(PROVIDER_KEY);
    expect(JSON.stringify(body)).not.toContain(DEPLOYMENT_KEY);
  });
});
