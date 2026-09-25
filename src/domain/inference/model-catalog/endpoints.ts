/**
 * Local router topology and endpoint resolution — the single source of truth
 * for every concrete { url, apiKey, model } an LLM call is made with.
 */

import { LOCAL_CONFIG, ONLINE_CONFIG } from "./modes";
import { resolveLocalEndpoint } from "./local-endpoint";

// The local router's alias→slot map and the slot ports themselves live in
// ./local-endpoint, next to the rule that resolves the endpoint they serve.

export const LOCAL_ROUTER_BASE_URL = "http://localhost:8090/v1/chat/completions";
export const LOCAL_FLASH_URL = "http://localhost:8082/v1/chat/completions";
export const LOCAL_BRAIN_URL = "http://localhost:8081/v1/chat/completions";
export const LOCAL_VISION_URL = "http://localhost:8083/v1/chat/completions";

// ─────────────────────────────────────────────────
// HELPERS — mirror config.py functions
// ─────────────────────────────────────────────────

/**
 * Resolves which model ID to send to temp_router for a given use-case.
 *
 * The temp_router maps Gemini aliases to the real Qwen ports:
 *   gemini-1.5-flash  → port 8082 → Qwen 3.5 2B  (fast, no thinking)
 *   gemini-1.5-pro    → port 8081 → Qwen 3.5 9B  (thinking enabled)
 *
 * @param task  "base" = fast/cheap (decisions, NER, titles, suggestions)
 *              "complex" = high-quality (query answering, analysis, ingestion)
 * @param settings  optional user settings — uses LOCAL_CONFIG defaults if absent
 */
export function resolveLocalModel(
  task: "base" | "complex",
  settings?: Record<string, unknown>,
): string {
  if (task === "complex") {
    return (settings?.LOCAL_COMPLEX_MODEL as string) || LOCAL_CONFIG.COMPLEX_MODEL;
  }
  return (settings?.LOCAL_BASE_MODEL as string) || LOCAL_CONFIG.BASE_MODEL;
}

/**
 * Resolves which model ID to send to the cloud LLM for a given use-case.
 */
export function resolveCloudModel(
  task: "base" | "complex",
  settings?: Record<string, unknown>,
): string {
  if (task === "complex") {
    return (settings?.CLOUD_COMPLEX_MODEL as string) || ONLINE_CONFIG.COMPLEX_MODEL;
  }
  return (settings?.CLOUD_BASE_MODEL as string) || ONLINE_CONFIG.BASE_MODEL;
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINT RESOLUTION — the single source of truth for all LLM calls
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Concrete LLM call parameters — everything needed to make one fetch() call.
 */
export interface ModelEndpoint {
  url: string;
  apiKey: string;
  model: string;
  /** Provider name — useful for logging / debugging */
  provider: string;
}

/**
 * Provider → base chat-completions URL.
 * These are the canonical OpenAI-compatible endpoints for each provider.
 * Local/custom providers override the URL via settings.LOCAL_MODEL_API_BASE or MODEL_API_BASE.
 */
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

export const PROVIDER_URLS: Record<string, string> = {
  arcanode: "https://llm.arcanode.io/v1/chat/completions",
  openai: OPENAI_URL,
  anthropic: "https://api.anthropic.com/v1/messages",
  "openrouter/openai": "https://openrouter.ai/api/v1/chat/completions",
  "openrouter/anthropic": "https://openrouter.ai/api/v1/chat/completions",
  "openrouter/google": "https://openrouter.ai/api/v1/chat/completions",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
  azure: "", // requires settings.MODEL_API_BASE (per-deployment URL)
  ollama: "http://localhost:11434/v1/chat/completions",
  local: LOCAL_ROUTER_BASE_URL,
};

/**
 * Legacy provider names written into deployed tenant configs, where the mode
 * ended up inside the name. The resolver canonicalises them before the URL
 * and key tables are consulted — an unaliased "arcanode-cloud" fell through
 * to the OpenAI URL with no key, and guests saw "No API key configured".
 */
const PROVIDER_NAME_ALIASES: Record<string, string> = {
  "arcanode-cloud": "arcanode",
  "arcanode-local": "local",
};

/**
 * The canonical name of a provider.
 *
 * Deployed tenant configs wrote the mode INTO the provider name; without this
 * an unaliased "arcanode-cloud" fell through to the OpenAI URL with no key,
 * and guests saw "No API key configured".
 */
export function canonicalProvider(provider: string): string {
  return PROVIDER_NAME_ALIASES[provider] ?? provider;
}

/**
 * Provider → which key name in settings.API_KEYS to read the API key from.
 * If a provider maps to multiple keys (azure), the first non-empty one wins.
 */
const PROVIDER_KEY_FIELD: Record<string, string[]> = {
  arcanode: ["arcanode_api_key"],
  openai: ["openai_api_key"],
  anthropic: ["anthropic_api_key"],
  "openrouter/openai": ["openrouter_api_key"],
  "openrouter/anthropic": ["openrouter_api_key"],
  "openrouter/google": ["openrouter_api_key"],
  gemini: ["gemini_api_key"],
  groq: ["groq_api_key"],
  azure: ["azure_api_key"],
  ollama: [], // no key required
  // llama.cpp verifies --api-key, so a local deployment can require one. The UI
  // stores it as API_KEYS.local_api_key; the env fallback resolves to LOCAL_API_KEY
  // ("local_api_key".toUpperCase()). Empty/absent → LOCAL_CONFIG.API_KEY below.
  local: ["local_api_key"],
};

/**
 * Resolves the concrete { url, apiKey, model } for a single LLM call.
 *
 * Handles ALL combinations automatically:
 *   - base=OpenAI + complex=Gemini  → two different URLs + two different keys
 *   - local mode with custom API base → uses LOCAL_MODEL_API_BASE from settings
 *   - local mode with an API key    → reads it from API_KEYS (paranoid deployments)
 *   - azure with per-deployment URL → reads MODEL_API_BASE from settings
 *   - ollama / no-key providers     → empty string apiKey, default local URL
 *
 * @param task       "base" (fast/cheap) or "complex" (high-quality)
 * @param settings   Raw settings object from Weaviate TenantConfig — may be undefined
 *                   (falls back to environment defaults)
 */
export function resolveModelEndpoint(
  task: "base" | "complex",
  settings?: Record<string, unknown>,
): ModelEndpoint {
  const mode = (settings?.PROCESSING_MODE as string) || "cloud";
  const apiKeys = (settings?.API_KEYS as Record<string, string>) || {};

  // ── Resolve provider + model ────────────────────────────────────────────
  let provider: string;
  let model: string;

  if (mode === "local") {
    provider =
      task === "complex"
        ? (settings?.LOCAL_COMPLEX_PROVIDER as string) || LOCAL_CONFIG.COMPLEX_PROVIDER
        : (settings?.LOCAL_BASE_PROVIDER as string) || LOCAL_CONFIG.BASE_PROVIDER;
    model =
      task === "complex"
        ? (settings?.LOCAL_COMPLEX_MODEL as string) || LOCAL_CONFIG.COMPLEX_MODEL
        : (settings?.LOCAL_BASE_MODEL as string) || LOCAL_CONFIG.BASE_MODEL;
  } else {
    provider =
      task === "complex"
        ? (settings?.CLOUD_COMPLEX_PROVIDER as string) || ONLINE_CONFIG.COMPLEX_PROVIDER
        : (settings?.CLOUD_BASE_PROVIDER as string) || ONLINE_CONFIG.BASE_PROVIDER;
    model =
      task === "complex"
        ? (settings?.CLOUD_COMPLEX_MODEL as string) || ONLINE_CONFIG.COMPLEX_MODEL
        : (settings?.CLOUD_BASE_MODEL as string) || ONLINE_CONFIG.BASE_MODEL;
  }
  // Two names for the same gateway/door in stored configs — one canonical
  // provider from here on, so URL, key field and logs all agree.
  provider = canonicalProvider(provider);

  // ── Resolve URL ─────────────────────────────────────────────────────────
  let url: string;

  if (mode === "local") {
    // The configured endpoint, resolved by the one rule the ingestion uses too.
    // A tenant that names its own base is never second-guessed.
    url = resolveLocalEndpoint(settings).url;
  } else if (provider === "azure") {
    // Azure requires a full per-deployment URL in MODEL_API_BASE. Without one the
    // resolved url stays empty, which the endpoint test pins; turning that into a
    // throw is a behaviour change and belongs to its own commit.
    const azureBase = (settings?.MODEL_API_BASE as string) || "";
    url = azureBase
      ? `${azureBase.replace(/\/+$/, "")}/chat/completions`
      : (PROVIDER_URLS.azure ?? "");
  } else {
    // An unknown provider falls back to the OpenAI-compatible endpoint, which is
    // the same default the map documents for `openai` itself.
    url = PROVIDER_URLS[provider] ?? OPENAI_URL;
  }

  // ── Resolve API key ──────────────────────────────────────────────────────
  // Check API_KEYS map first (user-supplied), then environment variables as fallback.
  // Supports paranoid local setups that configure a key even for local providers.
  let apiKey = "";
  if (mode === "local" && provider === "local") {
    // The local provider has exactly one credential rule — the tenant's key,
    // then the environment's, then the tenant's LOCAL_API_KEY, then the dummy.
    // The ingestion reads the same rule, so the two cannot drift.
    apiKey = resolveLocalEndpoint(settings).apiKey;
  } else {
    const keyFields = PROVIDER_KEY_FIELD[provider] ?? [];
    for (const field of keyFields) {
      const fromSettings = apiKeys[field];
      if (fromSettings) {
        apiKey = fromSettings;
        break;
      }
      // Env var fallback: "gemini_api_key" → GEMINI_API_KEY
      const fromEnv = process.env[field.toUpperCase()];
      if (fromEnv) {
        apiKey = fromEnv;
        break;
      }
    }
    // A local deployment whose provider is not "local" still needs a key.
    if (!apiKey && mode === "local") {
      apiKey = resolveLocalEndpoint(settings).apiKey;
    }
  }

  return { url, apiKey, model, provider };
}

/**
 * The credential a provider is called with.
 *
 * The tenant's own key first, then the environment's. Every caller that needs
 * a provider's key reads it here, so the "which key name belongs to which
 * provider" table has exactly one reader.
 */
export function resolveProviderApiKey(
  provider: string,
  settings?: Record<string, unknown>,
): string {
  const apiKeys = (settings?.API_KEYS as Record<string, string>) || {};
  const keyFields = PROVIDER_KEY_FIELD[provider] ?? [];
  for (const field of keyFields) {
    const fromSettings = apiKeys[field];
    if (fromSettings) return fromSettings;
    // Env var fallback: "gemini_api_key" → GEMINI_API_KEY
    const fromEnv = process.env[field.toUpperCase()];
    if (fromEnv) return fromEnv;
  }
  return "";
}
