/**
 * The one rule for the local endpoint.
 *
 * Every local LLM call — the chat, the ingestion — has to answer two questions:
 * which server, and with which credential. Two code paths used to answer them
 * separately and they drifted, so a configured single-model server was
 * reachable for one and unreachable for the other.
 *
 * These cases pin the rule: where the base comes from, where the credential
 * comes from, and the normalisation that makes three spellings of the same
 * server resolve to the same URL.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  LOCAL_CONFIG,
  LOCAL_SLOTS,
  LOCAL_SLOT_HEALTH_KEYS,
  healthUrl,
  normaliseLocalBase,
  resolveLocalEndpoint,
} from "../../src/domain/inference/model-registry";

const ENV_KEYS = ["LOCAL_MODEL_API_BASE", "LOCAL_API_KEY"] as const;
const envSnapshot = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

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

describe("the slot topology", () => {
  it("names the three slots the router serves", () => {
    expect(LOCAL_SLOTS).toEqual({ brain: 8081, flash: 8082, ocr: 8083 });
  });

  it("reads the router's own health keys for those slots", () => {
    expect(LOCAL_SLOT_HEALTH_KEYS).toEqual({
      brain: "brain_8081",
      flash: "flash_8082",
      ocr: "ocr_8083",
    });
  });
});

describe("normalising a base", () => {
  it("keeps a base that already ends in /v1", () => {
    expect(normaliseLocalBase("http://gpu:9000/v1")).toBe("http://gpu:9000/v1");
  });

  it("strips a trailing slash", () => {
    expect(normaliseLocalBase("http://gpu:9000/v1/")).toBe("http://gpu:9000/v1");
  });

  it("strips the chat-completions suffix", () => {
    expect(normaliseLocalBase("http://gpu:9000/v1/chat/completions")).toBe("http://gpu:9000/v1");
  });

  it("adds the /v1 a bare origin is missing", () => {
    expect(normaliseLocalBase("http://gpu:9000")).toBe("http://gpu:9000/v1");
  });
});

describe("resolving the base", () => {
  it("prefers the tenant's own base", () => {
    process.env.LOCAL_MODEL_API_BASE = "http://env:1/v1";
    const endpoint = resolveLocalEndpoint({ LOCAL_MODEL_API_BASE: "http://tenant:2/v1" });

    expect(endpoint.base).toBe("http://tenant:2/v1");
    expect(endpoint.url).toBe("http://tenant:2/v1/chat/completions");
    expect(endpoint.source).toBe("settings");
  });

  it("falls back to the tenant's generic model base", () => {
    const endpoint = resolveLocalEndpoint({ MODEL_API_BASE: "http://tenant:2/v1" });

    expect(endpoint.base).toBe("http://tenant:2/v1");
    expect(endpoint.source).toBe("settings");
  });

  it("falls back to the environment", () => {
    process.env.LOCAL_MODEL_API_BASE = "http://env:1/v1";
    const endpoint = resolveLocalEndpoint({});

    expect(endpoint.base).toBe("http://env:1/v1");
    expect(endpoint.source).toBe("environment");
  });

  it("falls back to the built-in default", () => {
    const endpoint = resolveLocalEndpoint({});

    expect(endpoint.base).toBe(LOCAL_CONFIG.MODEL_API_BASE);
    expect(endpoint.source).toBe("default");
  });

  it("ignores an empty tenant base rather than resolving to nothing", () => {
    const endpoint = resolveLocalEndpoint({ LOCAL_MODEL_API_BASE: "   " });

    expect(endpoint.base).toBe(LOCAL_CONFIG.MODEL_API_BASE);
    expect(endpoint.source).toBe("default");
  });
});

describe("resolving the credential", () => {
  it("prefers the tenant's own key", () => {
    process.env.LOCAL_API_KEY = "env-key";
    const endpoint = resolveLocalEndpoint({ API_KEYS: { local_api_key: "tenant-key" } });

    expect(endpoint.apiKey).toBe("tenant-key");
    expect(endpoint.keySource).toBe("settings");
  });

  it("falls back to the environment", () => {
    process.env.LOCAL_API_KEY = "env-key";
    const endpoint = resolveLocalEndpoint({});

    expect(endpoint.apiKey).toBe("env-key");
    expect(endpoint.keySource).toBe("environment");
  });

  it("falls back to the tenant's LOCAL_API_KEY", () => {
    const endpoint = resolveLocalEndpoint({ LOCAL_API_KEY: "settings-key" });

    expect(endpoint.apiKey).toBe("settings-key");
    expect(endpoint.keySource).toBe("settings");
  });

  it("falls back to the dummy key last", () => {
    const endpoint = resolveLocalEndpoint({});

    expect(endpoint.apiKey).toBe(LOCAL_CONFIG.API_KEY);
    expect(endpoint.keySource).toBe("default");
  });
});

describe("the health URL", () => {
  it("is the origin's /health, which is where both servers answer", () => {
    expect(healthUrl("http://gpu:9000/v1")).toBe("http://gpu:9000/health");
  });

  it("drops a query string", () => {
    expect(healthUrl("http://gpu:9000/v1?token=1")).toBe("http://gpu:9000/health");
  });
});
