/**
 * Local router topology and endpoint resolution — the single source of truth
 * for every concrete { url, apiKey, model } an LLM call is made with.
 */

import { LOCAL_CONFIG, ONLINE_CONFIG } from "./modes";

// Local temp_router port map — Gemini model IDs ONLY.
// These MUST match the --alias values used in start_agents.sh.
// No GPT/OpenAI aliases: the backend sends Gemini names natively;
// introducing GPT names here would corrupt the model field and degrade quality.
export const LOCAL_ROUTER_PORTS: Record<string, number> = {
  // Flash slot → port 8082 (fast model, no thinking, short ctx)
  "gemini-1.5-flash": 8082,
  "gemini-1.5-flash-8b": 8082,
  "gemini-2.0-flash": 8082,
  "gemini-2.0-flash-lite": 8082,
  "gemini-2.5-flash": 8082,
  "gemini-2.5-flash-lite": 8082,
  // Flash alt — DeepSeek-R1 Distill (reasoning at flash speed)
  "deepseek-r1-1.5b": 8082, // DeepSeek-R1-Distill-Qwen-2.5-1.5B
  // Brain slot → port 8081 (Qwen3.5-9B conversation | Qwen3-VL-32B big brain)
  "gemini-1.5-pro": 8081,
  "gemini-1.5-pro-latest": 8081,
  "gemini-2.5-pro": 8081,
  "gemini-2.5-pro-preview": 8081,
  // Brain alt — DeepSeek-R1 Distill models
  "deepseek-r1-7b": 8081, // DeepSeek-R1-Distill-Qwen-2.5-7B
  "deepseek-r1-8b": 8081, // DeepSeek-R1-0528-Qwen3-8B (latest)
  "deepseek-r1-llama-8b": 8081, // DeepSeek-R1-Distill-Llama-3-8B
  "deepseek-r1-14b": 8081, // DeepSeek-R1-Distill-Qwen-2.5-14B
  // Big Brain — also on 8081 (when big_brain mode loaded, all aliases served there)
  "gemini-big-brain": 8081,
  // OCR slot → port 8083 (Qwen3-VL-8B-Thinking via llama-server --mmproj, permanent)
  "gemini-1.5-pro-vision": 8083, // default OCR alias (Qwen3-VL-8B-Thinking)
  // Qwen3-VL size variants — all route to :8083.
  // Physical model served = whatever GGUF was loaded at startup or swapped via API.
  // Hot-swap: POST /api/custom/swap-slot-model { slot: "ocr", model: "<alias>" }
  "gemini-vl-2b": 8083, // Qwen3-VL-2B Instruct
  "gemini-vl-2b-think": 8083, // Qwen3-VL-2B Thinking
  "gemini-vl-4b": 8083, // Qwen3-VL-4B Instruct
  "gemini-vl-4b-think": 8083, // Qwen3-VL-4B Thinking
  "gemini-vl-8b": 8083, // Qwen3-VL-8B Instruct
  "gemini-vl-30b": 8083, // Qwen3-VL-30B-A3B Thinking (solo OCR)
  "gemini-vl-30b-instruct": 8083, // Qwen3-VL-30B-A3B Instruct (solo OCR)
  // 32B OCR entries removed — use Big Brain (gemini-big-brain on :8081) instead
  // OCR slot alt (port 8083) — DeepSeek-OCR-2, offloaded on demand for ingestion
  "gemini-ocr-2": 8083,
  // ── Gemma 4 — spread across slots exactly like every other model family ──────
  //
  // OCR slot (8083) — multimodal vision aliases (text + image + audio, requires --mmproj):
  //   Configure as LOCAL_OCR_MODEL in Settings → Extraction Model.
  "gemma-4-e2b": 8083, // Gemma-4-E2B-it  Q8  ~4 GB   128K ctx
  "gemma-4-e4b": 8083, // Gemma-4-E4B-it  Q8  ~6 GB   128K ctx
  "gemma-4-26b": 8083, // Gemma-4-26B-A4B UD-Q4 ~18 GB 256K ctx MoE
  "gemma-4-31b": 8083, // Gemma-4-31B-it  UD-Q4 ~20 GB 256K ctx
  // Flash slot (8082) — E2B as a fast text-only model (no --mmproj needed):
  //   Configure as LOCAL_BASE_MODEL in Settings → Processing Model.
  "gemma-4-e2b-flash": 8082, // Gemma-4-E2B as Flash replacement
  // Brain slot (8081) — E4B as a thinking text model (no --mmproj needed):
  //   Configure as LOCAL_COMPLEX_MODEL in Settings → Complex Model.
  "gemma-4-e4b-brain": 8081, // Gemma-4-E4B as Brain replacement
};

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

  // ── Resolve URL ─────────────────────────────────────────────────────────
  let url: string;

  if (mode === "local") {
    // Prefer user-configured LOCAL_MODEL_API_BASE, then settings.MODEL_API_BASE,
    // then provider default (temp_router), then hard fallback
    const localBase =
      (settings?.LOCAL_MODEL_API_BASE as string) ||
      (settings?.MODEL_API_BASE as string) ||
      LOCAL_CONFIG.MODEL_API_BASE;
    // Strip trailing slash, append /chat/completions if needed
    const base = localBase.replace(/\/+$/, "");
    url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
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
  const keyFields = PROVIDER_KEY_FIELD[provider] ?? [];
  let apiKey = "";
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

  // Local providers default to the dummy key the temp_router expects
  if (!apiKey && mode === "local") {
    apiKey = (settings?.LOCAL_API_KEY as string) || LOCAL_CONFIG.API_KEY;
  }

  return { url, apiKey, model, provider };
}
