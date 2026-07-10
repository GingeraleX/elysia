import { afterEach, describe, expect, it } from "bun:test";
import * as registry from "../../src/domain/inference/model-registry";
import { resolveStackRoute } from "../../src/application/ingestion/extract/routing";
import {
  CLOUD_EMBED_MODELS,
  LOCAL_CONFIG,
  LOCAL_EMBED_MODELS,
  LOCAL_MODEL_DISPLAY_NAMES,
  MODEL_DISPLAY_NAMES,
  MODEL_SWAP_CATALOG,
  PROCESSING_MODES,
  PROVIDER_URLS,
  apiKeyToProvider,
  buildModelsResponse,
  getAvailableModels,
  getAvailableProviders,
  getDefaultConfigForMode,
  getDisplayNameForGguf,
  getMaxOutputTokens,
  getModelContextSize,
  getModelMaxContext,
  getSlotCatalog,
  isGemma4Alias,
  isProcessingMode,
  needsThinkingDisable,
  providerToApiKeys,
  providerToModels,
  resolveCloudModel,
  resolveEmbedModel,
  resolveLocalModel,
  resolveLocalEndpoint,
  resolveModelEndpoint,
  resolveOcrModel,
  resolveSwapModel,
} from "../../src/domain/inference/model-registry";
import { at, entry } from "../support/narrow";

const ENV_KEYS = ["GEMINI_API_KEY", "LOCAL_API_KEY", "ARCANODE_API_KEY"] as const;
const envSnapshot = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const [key, value] of envSnapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type Models = ReturnType<typeof buildModelsResponse>;

/** The picker entry for one model, with the missing case named in the failure. */
const pickerEntry = (response: Models, provider: string, modelId: string) =>
  entry(
    entry(response, provider, `provider "${provider}"`),
    modelId,
    `model "${provider}/${modelId}"`,
  );

describe("processing modes", () => {
  it("narrows only the modes the runtime understands", () => {
    expect(PROCESSING_MODES).toEqual(["cloud", "local"]);
    expect(isProcessingMode("local")).toBe(true);
    expect(isProcessingMode("cloud")).toBe(true);
    expect(isProcessingMode("hybrid")).toBe(false);
    expect(isProcessingMode(1)).toBe(false);
    expect(isProcessingMode(undefined)).toBe(false);
  });

  it("returns the config defaults for each mode", () => {
    expect(getDefaultConfigForMode("local").BASE_PROVIDER).toBe("local");
    expect(getDefaultConfigForMode("cloud").BASE_PROVIDER).toBe("arcanode");
  });
});

describe("provider maps", () => {
  it("maps an api key name to every provider it unlocks", () => {
    expect(apiKeyToProvider.openrouter_api_key).toEqual([
      "openrouter/openai",
      "openrouter/anthropic",
      "openrouter/google",
    ]);
    expect(providerToApiKeys.ollama).toEqual([]);
  });

  it("keeps the three provider maps in step", () => {
    for (const provider of Object.keys(providerToModels)) {
      expect(providerToApiKeys[provider]).toBeDefined();
    }
  });

  it("unions available models without duplicates", () => {
    const models = getAvailableModels(["gemini_api_key", "openrouter_api_key"]);
    expect(models.length).toBe(12);
    expect(new Set(models).size).toBe(models.length);
    // gemini-2.5-flash is reachable from gemini, openrouter/google — listed once.
    expect(models.filter((model) => model === "gemini-2.5-flash")).toHaveLength(1);
  });

  it("ignores unknown api key names", () => {
    expect(getAvailableModels(["nope"])).toEqual([]);
    expect(getAvailableProviders(["nope"])).toEqual([]);
  });

  it("unions available providers in first-seen order", () => {
    expect(getAvailableProviders(["groq_api_key", "openai_api_key"])).toEqual(["groq", "openai"]);
  });
});

describe("model resolution", () => {
  it("prefers tenant settings over the config defaults", () => {
    expect(resolveLocalModel("base")).toBe(LOCAL_CONFIG.BASE_MODEL);
    expect(resolveLocalModel("base", { LOCAL_BASE_MODEL: "gemma-4-e2b-flash" })).toBe(
      "gemma-4-e2b-flash",
    );
    expect(resolveCloudModel("complex", { CLOUD_COMPLEX_MODEL: "gemini-2.5-pro" })).toBe(
      "gemini-2.5-pro",
    );
    expect(resolveCloudModel("complex")).toBe("auto");
  });

  it("resolves an embedding model per mode", () => {
    expect(resolveEmbedModel("local")).toBe(at(LOCAL_EMBED_MODELS).value);
    expect(resolveEmbedModel("cloud")).toBe(at(CLOUD_EMBED_MODELS).value);
    expect(resolveEmbedModel("local", { LOCAL_EMBED_MODEL: "Xenova/gte-small" })).toBe(
      "Xenova/gte-small",
    );
  });

  it("falls the OCR model back to the complex model of its mode", () => {
    expect(resolveOcrModel("local", { LOCAL_COMPLEX_MODEL: "gemma-4-26b" })).toBe("gemma-4-26b");
    expect(resolveOcrModel("cloud", { CLOUD_COMPLEX_MODEL: "gemini-2.5-pro" })).toBe(
      "gemini-2.5-pro",
    );
    expect(resolveOcrModel("local", { LOCAL_OCR_MODEL: "gemini-ocr-2" })).toBe("gemini-ocr-2");
  });
});

describe("endpoint resolution", () => {
  it("defaults a guest to the arcanode gateway", () => {
    delete process.env.ARCANODE_API_KEY;
    const endpoint = resolveModelEndpoint("base");
    expect(endpoint.provider).toBe("arcanode");
    expect(endpoint.model).toBe("auto");
    expect(endpoint.url).toBe(entry(PROVIDER_URLS, "arcanode"));
    expect(endpoint.apiKey).toBe("");
  });

  it("appends /chat/completions to a local base without one", () => {
    const endpoint = resolveModelEndpoint("base", {
      PROCESSING_MODE: "local",
      LOCAL_MODEL_API_BASE: "http://gpu:9000/v1/",
    });
    expect(endpoint.url).toBe("http://gpu:9000/v1/chat/completions");
    expect(endpoint.provider).toBe("local");
    expect(endpoint.model).toBe(LOCAL_CONFIG.BASE_MODEL);
  });

  it("leaves a local base that already ends in /chat/completions alone", () => {
    const endpoint = resolveModelEndpoint("complex", {
      PROCESSING_MODE: "local",
      LOCAL_MODEL_API_BASE: "http://gpu:9000/v1/chat/completions",
    });
    expect(endpoint.url).toBe("http://gpu:9000/v1/chat/completions");
    expect(endpoint.model).toBe(LOCAL_CONFIG.COMPLEX_MODEL);
  });

  it("falls back to settings.MODEL_API_BASE for local deployments", () => {
    const endpoint = resolveModelEndpoint("base", {
      PROCESSING_MODE: "local",
      MODEL_API_BASE: "http://gatekeeper:8080/v1",
    });
    expect(endpoint.url).toBe("http://gatekeeper:8080/v1/chat/completions");
  });

  it("requires a per-deployment URL for azure", () => {
    const base = { PROCESSING_MODE: "cloud", CLOUD_BASE_PROVIDER: "azure" };
    expect(resolveModelEndpoint("base", base).url).toBe("");
    expect(
      resolveModelEndpoint("base", { ...base, MODEL_API_BASE: "https://acme.openai.azure.com/" })
        .url,
    ).toBe("https://acme.openai.azure.com/chat/completions");
  });

  it("prefers a tenant key over the environment", () => {
    process.env.GEMINI_API_KEY = "sk-env-gemini";
    const endpoint = resolveModelEndpoint("base", {
      PROCESSING_MODE: "cloud",
      CLOUD_BASE_PROVIDER: "gemini",
      API_KEYS: { gemini_api_key: "sk-tenant-gemini" },
    });
    expect(endpoint.apiKey).toBe("sk-tenant-gemini");
  });

  it("falls back to the environment key", () => {
    process.env.GEMINI_API_KEY = "sk-env-gemini";
    const endpoint = resolveModelEndpoint("base", {
      PROCESSING_MODE: "cloud",
      CLOUD_BASE_PROVIDER: "gemini",
      API_KEYS: {},
    });
    expect(endpoint.apiKey).toBe("sk-env-gemini");
  });

  it("settles on the local dummy key when nothing else is configured", () => {
    delete process.env.LOCAL_API_KEY;
    const endpoint = resolveModelEndpoint("base", { PROCESSING_MODE: "local" });
    expect(endpoint.apiKey).toBe(LOCAL_CONFIG.API_KEY);
  });

  it("reads the legacy gateway name 'arcanode-cloud' as plain arcanode", () => {
    // Deployed tenant configs wrote the mode INTO the provider name; without
    // this alias a guest in cloud mode landed on the OpenAI fallback URL with
    // no key — the showcase's "No API key configured for arcanode-cloud".
    const endpoint = resolveModelEndpoint("complex", {
      PROCESSING_MODE: "cloud",
      CLOUD_COMPLEX_PROVIDER: "arcanode-cloud",
    });
    expect(endpoint.provider).toBe("arcanode");
    expect(endpoint.url).toBe(entry(PROVIDER_URLS, "arcanode"));
  });

  it("reads the legacy local name 'arcanode-local' as the local provider", () => {
    const endpoint = resolveModelEndpoint("base", {
      PROCESSING_MODE: "local",
      LOCAL_BASE_PROVIDER: "arcanode-local",
      LOCAL_MODEL_API_BASE: "http://gpu:9000/v1",
    });
    expect(endpoint.provider).toBe("local");
    expect(endpoint.url).toBe("http://gpu:9000/v1/chat/completions");
  });
});

describe("one endpoint for the chat and the ingestion", () => {
  // The chat and the ingestion used to answer "which server?" separately and
  // they drifted: the chat honoured the configured base while the ingestion
  // treated it as a multi-slot router and derived a port from it. A configured
  // single-model server was therefore reachable for one and unreachable for
  // the other. These cases pin that they cannot drift again.

  it("calls the same URL for both", () => {
    const settings = {
      PROCESSING_MODE: "local",
      LOCAL_MODEL_API_BASE: "http://gpu:9000/v1",
    };

    const chat = resolveModelEndpoint("base", settings);
    const ingestion = resolveStackRoute(settings);

    expect(chat.url).toBe(ingestion.routerUrl);
    expect(chat.url).toBe(ingestion.visionUrl);
  });

  it("calls both with the same credential", () => {
    const settings = {
      PROCESSING_MODE: "local",
      LOCAL_MODEL_API_BASE: "http://gpu:9000/v1",
      API_KEYS: { local_api_key: "tenant-key" },
    };

    const chat = resolveModelEndpoint("base", settings);
    const ingestion = resolveStackRoute(settings);

    expect(chat.apiKey).toBe("tenant-key");
    expect(resolveLocalEndpoint(settings).apiKey).toBe(chat.apiKey);
    expect(ingestion.endpoint).toBe(resolveLocalEndpoint(settings).base);
  });
});

describe("catalog response", () => {
  it("describes every provider in providerToModels", () => {
    const response = buildModelsResponse();
    expect(Object.keys(response).sort()).toEqual(Object.keys(providerToModels).sort());
    for (const [provider, models] of Object.entries(providerToModels)) {
      expect(Object.keys(entry(response, provider, `provider "${provider}"`))).toEqual(models);
      expect(pickerEntry(response, provider, at(models)).api_keys).toEqual(
        entry(providerToApiKeys, provider, `api keys for "${provider}"`),
      );
    }
  });

  it("lets the local display names win over the cloud ones", () => {
    const response = buildModelsResponse();
    expect(pickerEntry(response, "local", "gemini-2.5-pro").name).toBe(
      "Qwen3.5 9B  (Thinking · 128k ctx · Q4)",
    );
    expect(pickerEntry(response, "gemini", "gemini-2.5-pro").name).toBe(
      entry(MODEL_DISPLAY_NAMES, "gemini-2.5-pro"),
    );
    expect(pickerEntry(response, "local", "gemini-2.5-pro").name).not.toBe(
      pickerEntry(response, "gemini", "gemini-2.5-pro").name,
    );
  });

  it("hints speed and accuracy from the provider profile", () => {
    const response = buildModelsResponse();
    expect(pickerEntry(response, "local", "gemma-4-31b")).toMatchObject({
      speed: "slow",
      accuracy: "high",
    });
    expect(pickerEntry(response, "local", "gemma-4-e2b")).toMatchObject({
      speed: "fast",
      accuracy: "medium",
    });
    expect(pickerEntry(response, "openai", "gpt-4.1-nano")).toMatchObject({
      speed: "fast",
      accuracy: "low",
    });
  });

  it("uses the local display names for every local alias", () => {
    for (const model of entry(providerToModels, "local")) {
      expect(LOCAL_MODEL_DISPLAY_NAMES[model]).toBeDefined();
    }
  });
});

describe("swap catalog", () => {
  it("resolves a catalog key directly", () => {
    expect(resolveSwapModel("flash")).toBe(entry(MODEL_SWAP_CATALOG, "flash"));
  });

  it("resolves an exact alias", () => {
    expect(resolveSwapModel("gemini-1.5-flash")).toBe(entry(MODEL_SWAP_CATALOG, "flash"));
    expect(resolveSwapModel("gemini-1.5-pro-vision")?.gguf).toBe(
      entry(MODEL_SWAP_CATALOG, "vl-8b-think").gguf,
    );
  });

  it("remaps a legacy alias before looking anything up", () => {
    expect(resolveSwapModel("gemini-1.5-pro")).toBe(entry(MODEL_SWAP_CATALOG, "ds-r1-14b"));
    expect(resolveSwapModel("gemini-big-brain")).toBe(entry(MODEL_SWAP_CATALOG, "big-brain"));
  });

  it("falls back to the default entry of the routing port", () => {
    const flash = resolveSwapModel("gemini-2.5-flash");
    expect(flash?.gguf).toBe("Qwen3.5-4B-Q4_K_M.gguf");
    expect(flash?.label).toContain("★ DEFAULT");

    const brain = resolveSwapModel("gemini-1.5-pro-latest");
    expect(brain?.label).toContain("★ DEFAULT");
    expect(brain?.port).toBe(8081);
  });

  it("never resolves a longer alias to a shorter one by substring", () => {
    // gemini-2.5-flash-lite is the 0.8B alias; gemini-2.5-flash is the 4B default.
    expect(resolveSwapModel("gemini-2.5-flash-lite")?.gguf).toBe("Qwen3.5-0.8B-Q8_0.gguf");
    expect(resolveSwapModel("gemini-2.5-flash")?.gguf).toBe("Qwen3.5-4B-Q4_K_M.gguf");
  });

  it("returns null for a cloud model", () => {
    expect(resolveSwapModel("gpt-4o")).toBeNull();
  });

  it("partitions the catalog by slot", () => {
    for (const slot of ["flash", "brain", "ocr"] as const) {
      const entries = getSlotCatalog(slot);
      const expected = Object.values(MODEL_SWAP_CATALOG).filter((spec) => spec.slot === slot);
      expect(Object.keys(entries)).toHaveLength(expected.length);
      for (const spec of Object.values(entries)) expect(spec.slot).toBe(slot);
    }
  });
});

describe("context budget", () => {
  it("reads the context window from the catalog", () => {
    expect(getModelContextSize("ocr-2")).toBe(8192);
    expect(getModelMaxContext("ocr-2")).toBe(8192);
    expect(getModelContextSize("gpt-4o")).toBeUndefined();
    expect(getModelMaxContext("gpt-4o")).toBeUndefined();
  });

  it("caps the output tokens at a fraction of the context window", () => {
    expect(getMaxOutputTokens("ocr-2", "chat")).toBe(2048);
    expect(getMaxOutputTokens("ocr-2", "ingestion")).toBe(4096);
    expect(getMaxOutputTokens("ocr-2", "chat", 512)).toBe(512);
  });

  it("uses the full budget for a model outside the catalog", () => {
    expect(getMaxOutputTokens("gpt-4o", "chat")).toBe(4096);
    expect(getMaxOutputTokens("gpt-4o", "ingestion")).toBe(16384);
    expect(getMaxOutputTokens("gpt-4o", "ingestion", 2048)).toBe(2048);
  });

  it("scales the ingestion budget to the input size", () => {
    expect(getMaxOutputTokens("gpt-4o", "ingestion", undefined, 4_000)).toBe(4096);
    expect(getMaxOutputTokens("gpt-4o", "ingestion", undefined, 10_000)).toBe(6144);
    expect(getMaxOutputTokens("gpt-4o", "ingestion", undefined, 50_000)).toBe(16384);
    expect(getMaxOutputTokens("gpt-4o", "ingestion", undefined, 200_000)).toBe(16384);
    // A hard budget still wins over the size bucket.
    expect(getMaxOutputTokens("gpt-4o", "ingestion", 100, 1_000)).toBe(100);
  });

  it("names the loaded model by its gguf file", () => {
    expect(getDisplayNameForGguf("DeepSeek-OCR-2")).toBe("DeepSeek OCR 2 (Document OCR · ~3.5 GB)");
    expect(getDisplayNameForGguf("missing.gguf", "gemini-ocr-2")).toBe(
      entry(LOCAL_MODEL_DISPLAY_NAMES, "gemini-ocr-2"),
    );
    expect(getDisplayNameForGguf("missing.gguf")).toBe("missing.gguf");
  });
});

describe("thinking detection", () => {
  it("recognises the whole gemma 4 family by prefix", () => {
    expect(isGemma4Alias("gemma-4-e2b")).toBe(true);
    expect(isGemma4Alias("GEMMA-4-E2B-FLASH")).toBe(true);
    expect(isGemma4Alias("gemma-2-9b-it")).toBe(false);
  });

  it("flags every alias that may emit a thinking block", () => {
    expect(needsThinkingDisable("gemma-4-26b")).toBe(true);
    expect(needsThinkingDisable("gemini-vl-8b-think")).toBe(true);
    expect(needsThinkingDisable("gemini-2.5-pro")).toBe(true);
    expect(needsThinkingDisable("deepseek-r1-7b")).toBe(true);
    expect(needsThinkingDisable("gemini-big-brain")).toBe(true);
    expect(needsThinkingDisable("gemini-2.5-flash")).toBe(false);
    expect(needsThinkingDisable("gemini-vl-8b")).toBe(false);
  });
});

describe("public surface", () => {
  it("keeps every symbol the app imports reachable from the barrel", () => {
    const required = [
      "apiKeyToProvider",
      "providerToModels",
      "providerToApiKeys",
      "LOCAL_CONFIG",
      "ONLINE_CONFIG",
      "LOCAL_ROUTER_PORTS",
      "PROVIDER_URLS",
      "PROCESSING_MODES",
      "isProcessingMode",
      "resolveLocalModel",
      "resolveCloudModel",
      "resolveModelEndpoint",
      "getAvailableModels",
      "getAvailableProviders",
      "getDefaultConfigForMode",
      "CLOUD_EMBED_MODELS",
      "LOCAL_EMBED_MODELS",
      "resolveEmbedModel",
      "resolveOcrModel",
      "MODEL_DISPLAY_NAMES",
      "LOCAL_MODEL_DISPLAY_NAMES",
      "buildModelsResponse",
      "registerProviderProfile",
      "inferSpeed",
      "inferAccuracy",
      "MODEL_SWAP_CATALOG",
      "LEGACY_ALIAS_REMAP",
      "resolveSwapModel",
      "getDisplayNameForGguf",
      "getModelContextSize",
      "getModelMaxContext",
      "getMaxOutputTokens",
      "isGemma4Alias",
      "needsThinkingDisable",
      "getSlotCatalog",
    ];
    for (const name of required) expect(name in registry).toBe(true);
  });
});
