/**
 * Model Registry
 * Exact TypeScript port of remote/elysia/elysia/config.py
 *
 * Matches:
 *   - provider_to_models
 *   - provider_to_api_keys
 *   - api_key_to_provider
 *   - LOCAL_CONFIG / ONLINE_CONFIG
 *   - get_available_models() / get_available_providers()
 */

export const PROCESSING_MODES = ["cloud", "local"] as const;

export type ProcessingMode = (typeof PROCESSING_MODES)[number];

/** Runtime narrowing for a processing mode crossing a request boundary. */
export function isProcessingMode(value: unknown): value is ProcessingMode {
  return typeof value === "string" && PROCESSING_MODES.some((mode) => mode === value);
}

// ─────────────────────────────────────────────────
// FROM config.py: api_key_to_provider
// ─────────────────────────────────────────────────
export const apiKeyToProvider: Record<string, string[]> = {
  arcanode_api_key: ["arcanode"],
  openai_api_key: ["openai"],
  anthropic_api_key: ["anthropic"],
  openrouter_api_key: ["openrouter/openai", "openrouter/anthropic", "openrouter/google"],
  gemini_api_key: ["gemini"],
  azure_api_key: ["azure"],
  groq_api_key: ["groq"],
};

// ─────────────────────────────────────────────────
// FROM config.py: provider_to_models
// ─────────────────────────────────────────────────
export const providerToModels: Record<string, string[]> = {
  // Arcanode — Enviria's own OpenAI-compatible gateway (FreeLLMAPI).
  // "auto" is its routing alias: the gateway picks the upstream model, so this
  // is the only model name that stays valid as upstreams change.
  arcanode: ["auto"],
  openai: ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o-mini", "gpt-4o"],
  anthropic: [
    "claude-sonnet-4-20250514",
    "claude-3-7-sonnet-20250219",
    "claude-3-5-haiku-20241022",
  ],
  "openrouter/openai": ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o-mini", "gpt-4o"],
  "openrouter/anthropic": ["claude-sonnet-4", "claude-3.7-sonnet", "claude-3.5-haiku"],
  "openrouter/google": [
    "gemini-2.5-flash",
    "gemini-2.0-flash-001",
    "gemini-2.5-pro",
    "gemini-2.5-flash-lite",
  ],
  gemini: ["gemini-2.5-flash", "gemini-2.0-flash-001", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
  groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "mixtral-8x7b-32768", "gemma2-9b-it"],
  azure: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo"],
  ollama: ["llama3.2", "mistral", "phi3", "qwen2.5"],
  // Local GPU stack (via temp_router on port 8090).
  // Aliases MUST match the --alias values in start_agents.sh.
  // All routing aliases live in LOCAL_ROUTER_PORTS (invisible to the UI for port resolution).
  local: [
    // ── Flash slot (port 8082) — load ONE gguf, all flash aliases accepted via multi-alias ──
    "gemini-2.5-flash-lite", // Qwen3.5-0.8B Q8  — ultra-fast, 32k ctx,  ~0.7 GB
    "gemini-1.5-flash-8b", // Qwen3.5-2B   Q8  — fast,       32k ctx,  ~2.2 GB
    "gemini-1.5-flash", // Qwen3.5-4B   Q4  — balanced,   32k ctx,  ~2.5 GB (default)
    // Flash slot alt — DeepSeek-R1 Distill (reasoning at flash speed)
    "deepseek-r1-1.5b", // DeepSeek-R1-Distill-Qwen-2.5-1.5B Q4 — reasoning flash, ~1 GB
    // Flash slot alt — Gemma 4 E2B (multimodal flash: text + image + audio, 4 GB, 128K ctx)
    "gemma-4-e2b-flash", // Gemma-4-E2B-it Q8  ~4 GB — fast multimodal, replaces Qwen flash
    // ── Brain slot (port 8081) — thinking model ─────────────────────────────────
    "gemini-2.5-pro", // Qwen3.5-9B   Q4  — thinking,  128k ctx,  ~6.0 GB (brain default)
    // "gemini-1.5-pro" removed — use "deepseek-r1-14b" directly. Legacy alias resolved by LEGACY_ALIAS_REMAP.
    // Brain slot alt — DeepSeek-R1 Distill models (select in Settings → Complex Model)
    "deepseek-r1-7b", // DeepSeek-R1-Distill-Qwen-2.5-7B Q4 — ~4.5 GB, with stack
    "deepseek-r1-8b", // DeepSeek-R1-0528-Qwen3-8B Q4     — ~5 GB, with stack (latest R1)
    "deepseek-r1-llama-8b", // DeepSeek-R1-Distill-Llama-3-8B Q4 — ~5 GB, with stack
    "deepseek-r1-14b", // DeepSeek-R1-Distill-Qwen-2.5-14B Q4 — ~9 GB, expert tier
    // Brain slot alt — Gemma 4 E4B (multimodal brain: text + image + audio, 6 GB, 128K ctx)
    "gemma-4-e4b-brain", // Gemma-4-E4B-it Q8  ~6 GB — reasoning multimodal brain
    // ── OCR slot (port 8083) — default: Qwen3-VL-8B-Thinking ───────────────────
    "gemini-1.5-pro-vision", // Qwen3-VL-8B-Thinking — default OCR, vision/extraction, 32k ctx
    // OCR slot variants — Qwen3-VL sizes (select in Settings → Extraction Model)
    // Real-time swap: POST /api/custom/swap-slot-model triggers hot-reload on :8083.
    "gemini-vl-2b", // Qwen3-VL-2B Instruct  ~2.2 GB, with full stack
    "gemini-vl-2b-think", // Qwen3-VL-2B Thinking  ~2.2 GB, with full stack
    "gemini-vl-4b", // Qwen3-VL-4B Instruct  ~3.5 GB, with full stack
    "gemini-vl-4b-think", // Qwen3-VL-4B Thinking  ~3.5 GB, with full stack
    "gemini-vl-8b", // Qwen3-VL-8B Instruct  ~5.5 GB, with full stack
    "gemini-vl-30b", // Qwen3-VL-30B-A3B Thinking ~18 GB solo OCR
    "gemini-vl-30b-instruct", // Qwen3-VL-30B-A3B Instruct ~18 GB solo OCR
    // 32B variants removed — use Big Brain mode instead (same GGUF, same solo requirement)
    // ── OCR slot alt (port 8083) — DeepSeek-OCR-2 via llama-server, offloaded on demand
    "gemini-ocr-2", // DeepSeek-OCR-2 — document OCR extraction, ~3.5 GB (load/unload for ingestion)
    // ── Gemma 4 OCR variants (port 8083 — multimodal, requires --mmproj) ──
    // E2B and E4B also have flash/brain aliases above for text-only slot usage.
    "gemma-4-e2b", // Gemma-4-E2B-it  Q8  ~4 GB   128K ctx  (OCR slot — text+image+audio)
    "gemma-4-e4b", // Gemma-4-E4B-it  Q8  ~6 GB   128K ctx  (OCR slot — text+image+audio)
    "gemma-4-26b", // Gemma-4-26B-A4B UD-Q4 ~18 GB 256K ctx MoE vision ★ BEST
    "gemma-4-31b", // Gemma-4-31B-it  UD-Q4 ~20 GB 256K ctx dense vision
    // ── Big Brain mode — Qwen3-VL-32B-Thinking solo, overrides all slots when loaded ──
    // NOTE: "gemini-1.5-pro" and "gemini-big-brain" removed — routing aliases only, not load aliases.
    // Use "deepseek-r1-14b" instead of "gemini-1.5-pro" in the brain slot dropdown.
    // Use the stack mode slider for big brain mode.
  ],
};

// ─────────────────────────────────────────────────
// FROM config.py: provider_to_api_keys
// ─────────────────────────────────────────────────
export const providerToApiKeys: Record<string, string[]> = {
  arcanode: ["arcanode_api_key"],
  openai: ["openai_api_key"],
  anthropic: ["anthropic_api_key"],
  "openrouter/openai": ["openrouter_api_key"],
  "openrouter/anthropic": ["openrouter_api_key"],
  "openrouter/google": ["openrouter_api_key"],
  gemini: ["gemini_api_key"],
  groq: ["groq_api_key"],
  azure: ["azure_api_key", "azure_api_base"],
  databricks: ["databricks_api_key", "databricks_api_base"],
  bedrock: ["aws_access_key_id", "aws_secret_access_key", "aws_region_name"],
  snowflake: ["snowflake_jwt", "snowflake_account_id"],
  ollama: [], // No key needed
  // Surfaced to the UI (GET /user/config/models → api_keys): llm.cpp verifies
  // --api-key, so picking any local model in Settings → AI Configuration must
  // prompt for it exactly like picking a Gemini model prompts for gemini_api_key.
  // Stored per tenant in API_KEYS.local_api_key; LOCAL_API_KEY in the env is a
  // fallback for headless deploys, not a substitute for the prompt.
  local: ["local_api_key"],
};

// ─────────────────────────────────────────────────
// FROM config.py: LOCAL_CONFIG / ONLINE_CONFIG
// ─────────────────────────────────────────────────
export const LOCAL_CONFIG = {
  BASE_MODEL: "gemini-1.5-flash", // → port 8082 → Qwen3-4B (balanced default)
  COMPLEX_MODEL: "gemini-2.5-pro", // → port 8081 → Qwen3.5-9B (new brain default)
  BASE_PROVIDER: "local",
  COMPLEX_PROVIDER: "local",
  // Deployment truth first: LOCAL_MODEL_API_BASE is where this install's router /
  // gatekeeper actually lives (:8090 in the dev stack, the gatekeeper door on a GPU box).
  MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE || "http://127.0.0.1:8090/v1",
  // llama-server behind the gatekeeper verifies a real key; only the legacy
  // temp_router ignored auth. Env/settings win, the dummy is a last resort.
  API_KEY: process.env.LOCAL_API_KEY || "sk-local-no-key",
};

export const ONLINE_CONFIG = {
  // Default cloud configuration — this is what a guest resolves to, so it points
  // at our own gateway rather than at a provider that needs a tenant key.
  BASE_MODEL: "auto",
  COMPLEX_MODEL: "auto",
  BASE_PROVIDER: "arcanode",
  COMPLEX_PROVIDER: "arcanode",
  MODEL_API_BASE: null as string | null,
};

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
export const PROVIDER_URLS: Record<string, string> = {
  arcanode: "https://llm.arcanode.io/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions",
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
    // Azure requires a full per-deployment URL in MODEL_API_BASE
    const azureBase = (settings?.MODEL_API_BASE as string) || "";
    url = azureBase ? `${azureBase.replace(/\/+$/, "")}/chat/completions` : PROVIDER_URLS.azure;
  } else {
    url = PROVIDER_URLS[provider] || PROVIDER_URLS.openai;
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

/** Returns models available for a given set of API key names. Mirrors get_available_models() */
export function getAvailableModels(apiKeys: string[]): string[] {
  const models = new Set<string>();
  for (const key of apiKeys) {
    for (const provider of apiKeyToProvider[key] ?? []) {
      for (const model of providerToModels[provider] ?? []) {
        models.add(model);
      }
    }
  }
  return [...models];
}

/** Returns providers available for a given set of API key names. Mirrors get_available_providers() */
export function getAvailableProviders(apiKeys: string[]): string[] {
  const providers = new Set<string>();
  for (const key of apiKeys) {
    for (const provider of apiKeyToProvider[key] ?? []) {
      providers.add(provider);
    }
  }
  return [...providers];
}

/** Returns the config defaults for a given processing mode. */
export function getDefaultConfigForMode(mode: ProcessingMode) {
  return mode === "local" ? LOCAL_CONFIG : ONLINE_CONFIG;
}

// ─────────────────────────────────────────────────
// EMBEDDING MODEL CATALOG
// ─────────────────────────────────────────────────

/** Cloud vectorizer models (Weaviate text2vec-google / text2vec-openai) */
export const CLOUD_EMBED_MODELS: {
  value: string;
  label: string;
  provider: string;
  dims: number;
}[] = [
  {
    value: "gemini-embedding-001",
    label: "Gemini Embedding 001 (3072-dim)",
    provider: "gemini",
    dims: 3072,
  },
  {
    value: "text-embedding-3-small",
    label: "OpenAI Embed 3 Small (1536-dim)",
    provider: "openai",
    dims: 1536,
  },
  {
    value: "text-embedding-3-large",
    label: "OpenAI Embed 3 Large (3072-dim)",
    provider: "openai",
    dims: 3072,
  },
];

/** Local embedding models (run via @xenova/transformers — zero API key) */
export const LOCAL_EMBED_MODELS: { value: string; label: string; dims: number }[] = [
  { value: "Xenova/all-MiniLM-L6-v2", label: "MiniLM-L6 v2  (Fast · 384-dim)", dims: 384 },
  {
    value: "Xenova/all-mpnet-base-v2",
    label: "MPNet Base v2  (Best quality · 768-dim)",
    dims: 768,
  },
  { value: "Xenova/gte-small", label: "GTE Small  (Structured data · 384-dim)", dims: 384 },
  {
    value: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    label: "Multilingual MiniLM  (96 langs · 384-dim)",
    dims: 384,
  },
];

// ─────────────────────────────────────────────────

/**
 * Returns the embedding model to use for Weaviate vectorization.
 * Cloud → Gemini/OpenAI via Weaviate native vectorizer.
 * Local → @xenova/transformers sentence-transformer model ID.
 */
export function resolveEmbedModel(
  mode: "cloud" | "local",
  settings?: Record<string, unknown>,
): string {
  if (mode === "local") {
    return (settings?.LOCAL_EMBED_MODEL as string) || LOCAL_EMBED_MODELS[0].value;
  }
  return (settings?.CLOUD_EMBED_MODEL as string) || CLOUD_EMBED_MODELS[0].value;
}

/**
 * Returns the OCR/extraction model alias for ingestion.
 *
 * Cloud mode: CLOUD_OCR_MODEL ?? CLOUD_COMPLEX_MODEL (e.g. gemini-2.5-pro)
 * Local mode: LOCAL_OCR_MODEL  ?? LOCAL_COMPLEX_MODEL  (e.g. gemini-1.5-pro → Qwen 9B)
 *
 * This lets users configure a dedicated extraction model independently from
 * the main chat model in both cloud and local modes.
 */
export function resolveOcrModel(
  mode: "cloud" | "local" = "local",
  settings?: Record<string, unknown>,
): string {
  if (mode === "cloud") {
    return (settings?.CLOUD_OCR_MODEL as string) || resolveCloudModel("complex", settings);
  }
  return (settings?.LOCAL_OCR_MODEL as string) || resolveLocalModel("complex", settings);
}
// Keys must match the model IDs in providerToModels exactly.
// Local model IDs (gemini-1.5-*, gemini-big-brain) are NOT listed here —
// they are fully covered by LOCAL_MODEL_DISPLAY_NAMES which takes precedence
// for the "local" provider in buildModelsResponse().
export const MODEL_DISPLAY_NAMES: Record<string, string> = {
  // Arcanode gateway — "auto" lets the gateway choose the upstream model.
  auto: "Auto",
  // OpenAI
  "gpt-4.1": "GPT-4.1",
  "gpt-4.1-mini": "GPT-4.1 Mini",
  "gpt-4.1-nano": "GPT-4.1 Nano",
  "gpt-4o-mini": "GPT-4o Mini",
  "gpt-4o": "GPT-4o",
  // Anthropic
  "claude-sonnet-4-20250514": "Claude Sonnet 4",
  "claude-3-7-sonnet-20250219": "Claude 3.7 Sonnet",
  "claude-3-5-haiku-20241022": "Claude 3.5 Haiku",
  // OpenRouter aliases (same display names as direct providers)
  "claude-sonnet-4": "Claude Sonnet 4",
  "claude-3.7-sonnet": "Claude 3.7 Sonnet",
  "claude-3.5-haiku": "Claude 3.5 Haiku",
  // Gemini / OpenRouter Google
  "gemini-2.5-flash": "Gemini 2.5 Flash",
  "gemini-2.5-flash-lite": "Gemini 2.5 Flash Lite",
  "gemini-2.5-pro": "Gemini 2.5 Pro",
  "gemini-2.0-flash-001": "Gemini 2.0 Flash",
  // Groq
  "llama-3.3-70b-versatile": "Llama 3.3 70B",
  "llama-3.1-8b-instant": "Llama 3.1 8B (Instant)",
  "mixtral-8x7b-32768": "Mixtral 8x7B",
  "gemma2-9b-it": "Gemma 2 9B",
  // Azure
  "gpt-4-turbo": "GPT-4 Turbo",
  // Ollama
  "llama3.2": "Llama 3.2",
  mistral: "Mistral 7B",
  phi3: "Phi-3",
  "qwen2.5": "Qwen 2.5",
};

/**
 * Provider-specific display name overrides.
 * Used by buildModelsResponse() when a model ID exists in multiple providers
 * with different human-readable names (e.g. gemini-2.5-pro → "Gemini 2.5 Pro" for cloud,
 * "Qwen3.5 9B" for local).
 */
export const LOCAL_MODEL_DISPLAY_NAMES: Record<string, string> = {
  // Flash slot (port 8082):
  "gemini-2.5-flash-lite": "Qwen3.5 0.8B  (Ultra-fast · 32k ctx · Q8)",
  "gemini-1.5-flash-8b": "Qwen3.5 2B  (Fast · 32k ctx · Q8)",
  "gemini-1.5-flash": "Qwen3.5 4B  (Balanced · 32k ctx · Q4)",
  // Flash alt — DeepSeek-R1 Distill:
  "deepseek-r1-1.5b": "DeepSeek R1 Distill 1.5B  (Reasoning flash · 32k ctx · Q4)",
  // Brain slot (port 8081):
  "gemini-2.5-pro": "Qwen3.5 9B  (Thinking · 128k ctx · Q4)",
  "gemini-1.5-pro": "DeepSeek R1 14B  (Expert · 96k ctx · Q4)",
  // Brain alt — DeepSeek-R1 Distill models:
  "deepseek-r1-7b": "DeepSeek R1 Distill 7B  (Qwen-2.5 · reasoning · ~4.5 GB · with stack)",
  "deepseek-r1-8b": "DeepSeek R1-0528 8B  (Qwen3 · latest R1 distill · ~5 GB · with stack)",
  "deepseek-r1-llama-8b": "DeepSeek R1 Distill 8B  (Llama-3 · reasoning · ~5 GB · with stack)",
  "deepseek-r1-14b": "DeepSeek R1 Distill 14B  (Qwen-2.5 · expert · ~9 GB · tight with stack)",
  // OCR slot (port 8083 — Qwen3-VL-8B-Thinking, permanent alongside Flash+Brain):
  "gemini-1.5-pro-vision": "Qwen3-VL-8B Thinking  (OCR · vision · 32k ctx) ★",
  // Qwen3-VL size variants — with full stack unless marked [solo]
  "gemini-vl-2b": "Qwen3-VL-2B Instruct  (OCR · ~2.2 GB · with stack)",
  "gemini-vl-2b-think": "Qwen3-VL-2B Thinking  (OCR · ~2.2 GB · with stack)",
  "gemini-vl-4b": "Qwen3-VL-4B Instruct  (OCR · ~3.5 GB · with stack)",
  "gemini-vl-4b-think": "Qwen3-VL-4B Thinking  (OCR · ~3.5 GB · with stack)",
  "gemini-vl-8b": "Qwen3-VL-8B Instruct  (OCR · ~5.5 GB · with stack)",
  "gemini-vl-30b": "Qwen3-VL-30B-A3B Thinking  (OCR · ~18 GB · solo)",
  "gemini-vl-30b-instruct": "Qwen3-VL-30B-A3B Instruct  (OCR · ~18 GB · solo)",
  // OCR slot alt (port 8083 — DeepSeek-OCR-2, offloaded on demand for ingestion):
  "gemini-ocr-2": "DeepSeek OCR 2  (Document OCR · offloaded for ingestion)",
  // Gemma 4 (port 8083 — OCR/vision slot, hot-swappable):
  "gemma-4-e2b": "Gemma 4 E2B  (OCR/Vision · 4 GB · 128K ctx · text+img+audio)",
  "gemma-4-e4b": "Gemma 4 E4B  (OCR/Vision · 6 GB · 128K ctx · text+img+audio)",
  "gemma-4-26b": "Gemma 4 26B-A4B MoE Vision  (18 GB · 256K ctx) ★ BEST",
  "gemma-4-31b": "Gemma 4 31B Dense Vision  (20 GB · 256K ctx)",
  // Gemma 4 Flash/Brain slot variants (port 8082 / 8081):
  "gemma-4-e2b-flash": "Gemma 4 E2B  (Flash · Multimodal · 4 GB · 128K · text+img+audio)",
  "gemma-4-e4b-brain": "Gemma 4 E4B  (Brain · Multimodal · 6 GB · 128K · text+img+audio)",
  // Big Brain (port 8081 solo — overrides all slots when loaded):
  "gemini-big-brain": "🧠 Qwen3-VL-32B Thinking  (Big Brain · 128k · vision+reasoning · solo)",
};

/**
 * Builds the models response shape expected by GET /user/config/models.
 * Matches: { [provider]: { [modelId]: { name, api_keys, speed, accuracy } } }
 * The `name` field is the human-readable display label used by the frontend UI.
 * Provider-specific overrides take precedence (e.g. local provider shows Qwen names,
 * not the Gemini names for shared model IDs like gemini-2.5-pro).
 */
export function buildModelsResponse(): Record<
  string,
  Record<string, { name: string; api_keys: string[]; speed: string; accuracy: string }>
> {
  const result: Record<
    string,
    Record<string, { name: string; api_keys: string[]; speed: string; accuracy: string }>
  > = {};

  // Per-provider display name overrides — takes precedence over MODEL_DISPLAY_NAMES
  const providerDisplayOverrides: Record<string, Record<string, string>> = {
    local: LOCAL_MODEL_DISPLAY_NAMES,
  };

  for (const [provider, models] of Object.entries(providerToModels)) {
    result[provider] = {};
    const keys = providerToApiKeys[provider] ?? [];
    const overrides = providerDisplayOverrides[provider] ?? {};
    for (const modelId of models) {
      result[provider][modelId] = {
        name: overrides[modelId] ?? MODEL_DISPLAY_NAMES[modelId] ?? modelId,
        api_keys: keys,
        speed: inferSpeed(provider, modelId),
        accuracy: inferAccuracy(provider, modelId),
      };
    }
  }

  return result;
}

/**
 * Provider profiles: how a family of model ids maps to the speed/accuracy hints
 * the picker shows. A new provider registers a profile — `registerProviderProfile`
 * — instead of editing two if-chains, and an unknown provider falls back to the
 * cloud heuristics.
 */
export interface ProviderProfile {
  speed(model: string): string;
  accuracy(model: string): string;
}

const LOCAL_PROFILE: ProviderProfile = {
  speed(model) {
    // Gemini flash aliases = fast local, pro aliases = slower (thinking enabled)
    if (model.includes("flash") || model === "deepseek-r1-1.5b") return "fast";
    if (model.includes("pro") || model.startsWith("deepseek-r1")) return "medium";
    if (model.includes("vl-2b") || model.includes("vl-4b")) return "fast";
    if (model.includes("vl-8b")) return "medium";
    if (model.includes("vl-30b") || model.includes("vl-32b")) return "slow";
    // Gemma 4 — E2B is edge/fast, E4B is medium, 26B MoE is medium, 31B dense is slow
    if (model === "gemma-4-e2b" || model === "gemma-4-e2b-flash") return "fast";
    if (model === "gemma-4-e4b" || model === "gemma-4-e4b-brain" || model === "gemma-4-26b")
      return "medium";
    if (model === "gemma-4-31b") return "slow";
    return "fast";
  },
  accuracy(model) {
    if (model.includes("pro") || model === "deepseek-r1-14b") return "high";
    if (model.startsWith("deepseek-r1")) return "high"; // all R1 distills excel at reasoning
    if (model.includes("vl-30b") || model.includes("vl-32b") || model.includes("big-brain"))
      return "high";
    // Gemma 4 — 26B/31B are high quality (82–85% MMLU Pro); E2B/E4B are medium
    if (model === "gemma-4-26b" || model === "gemma-4-31b") return "high";
    return "medium";
  },
};

const CLOUD_PROFILE: ProviderProfile = {
  speed(model) {
    if (
      model.includes("flash") ||
      model.includes("mini") ||
      model.includes("nano") ||
      model.includes("haiku") ||
      model.includes("instant")
    )
      return "fast";
    if (
      model.includes("pro") ||
      model.includes("opus") ||
      (model.includes("4.1") && !model.includes("mini"))
    )
      return "slow";
    return "medium";
  },
  accuracy(model) {
    if (
      model.includes("pro") ||
      model.includes("opus") ||
      model === "gpt-4.1" ||
      model === "gpt-4o" ||
      model.includes("claude-sonnet-4")
    )
      return "high";
    if (
      model.includes("mini") ||
      model.includes("nano") ||
      model.includes("haiku") ||
      model.includes("flash-lite")
    )
      return "low";
    return "medium";
  },
};

const providerProfiles = new Map<string, ProviderProfile>([
  ["local", LOCAL_PROFILE],
  ["ollama", LOCAL_PROFILE],
]);

/** Register how a provider's model ids map to speed/accuracy hints. */
export function registerProviderProfile(provider: string, profile: ProviderProfile): void {
  providerProfiles.set(provider.toLowerCase(), profile);
}

function profileFor(provider: string): ProviderProfile {
  return providerProfiles.get(provider.toLowerCase()) ?? CLOUD_PROFILE;
}

export function inferSpeed(provider: string, model: string): string {
  return profileFor(provider).speed(model);
}

export function inferAccuracy(provider: string, model: string): string {
  return profileFor(provider).accuracy(model);
}

// ─────────────────────────────────────────────────────────────────────────────
// MODEL SWAP CATALOG — maps model aliases to physical GGUF files + launch params
// Used by POST /api/custom/swap-slot-model for runtime hot-swap on any slot.
// ─────────────────────────────────────────────────────────────────────────────

export type SlotType = "flash" | "brain" | "ocr";

/**
 * Runtime type for local inference servers.
 * "llama-cpp"    → GGUF via llama-server (all GGUF models)
 * "transformers" → HuggingFace Safetensors via Python FastAPI wrapper (e.g. ocr2_server.py)
 * "mlx"          → future: Apple Silicon MLX models
 * "vllm"         → future: vLLM for larger models
 */
export type ModelRuntime = "llama-cpp" | "transformers" | "mlx" | "vllm";

export interface SlotModelSpec {
  /** Internal alias — matches LOCAL_ROUTER_PORTS key */
  alias: string;
  /** Physical GGUF filename (relative to MODEL_DIR), or directory name for transformers models */
  gguf: string;
  /** mmproj file for vision models (null for text-only) */
  mmproj: string | null;
  /** Target port */
  port: number;
  /** Which slot this model belongs to */
  slot: SlotType;
  /** Inference runtime — determines dispatch in swap_slot.sh and start_ocr_slot() */
  runtime: ModelRuntime;
  /** KV cache cost in GB per 1000 context tokens (per-model, derived from architecture) */
  kvGbPerKToken: number;
  /**
   * Default runtime context size (--ctx-size) for llama.cpp launch.
   * Chosen to balance quality and VRAM on a ~12–16 GB GPU.
   * The ResourcePlanner and UI can override this up to `modelMaxCtx`.
   */
  ctxSize: number;
  /**
   * Model architecture's maximum supported context window (tokens).
   * Qwen3.5 family = 262144 (256K, extensible to 1M via YaRN).
   * Qwen3-VL family = 262144 (256K).
   * DeepSeek-R1 family = 131072 (128K).
   * DeepSeek-OCR-2 = 8192 (8K recommended).
   * Users can raise ctxSize up to this value if they have sufficient VRAM.
   */
  modelMaxCtx: number;
  /** Batch size */
  batchSize: number;
  /** Extra llama-server flags (e.g. "-ngl 45" for CPU+GPU split) */
  extraFlags: string;
  /**
   * Total transformer decoder layers in this model.
   * Used by ResourcePlanner.computeNgl() to calculate a proportional -ngl
   * value when the model must be partially spilled to DDR5 system RAM.
   * 0 = transformers runtime (no -ngl, N/A).
   *
   * Values are the LLM decoder layer count only (vision encoder layers in
   * --mmproj are handled separately by llama.cpp and are not included here).
   *
   * NOTE: These are architecture constants — verify against the model's
   * config.json if exact layer count matters for your -ngl tuning.
   */
  numLayers: number;
  /** Human-readable label */
  label: string;
  /** Approximate VRAM usage */
  vram: string;
  /** HuggingFace repo for download */
  hfRepo: string;
  /** GGUF filename in HF repo (may differ from local name) */
  hfFilename: string;
  /** Recommended generation params (Instruct vs Thinking differ) */
  genParams: { temperature: number; topP: number; topK: number; presencePenalty: number };
}

/**
 * Master catalog of all locally-runnable models.
 * Key = download_models.py key (e.g. "vl-8b-think", "ds-r1-8b").
 * Used by:
 *   - POST /api/custom/swap-slot-model → look up GGUF, kill port, start new
 *   - GET /api/custom/model-catalog    → enumerate available models
 *   - download_models.py              → download logic (Python reads from this via API)
 */
export const MODEL_SWAP_CATALOG: Record<string, SlotModelSpec> = {
  // ── Flash slot models (port 8082) ─────────────────────────────────────────
  "flash-0.8b": {
    alias: "gemini-2.5-flash-lite",
    gguf: "Qwen3.5-0.8B-Q8_0.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.014,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 28,
    label: "Qwen3.5 0.8B (Ultra-fast · Q8)",
    vram: "~0.7 GB",
    hfRepo: "unsloth/Qwen3.5-0.8B-GGUF",
    hfFilename: "Qwen3.5-0.8B-Q8_0.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "flash-2b": {
    alias: "gemini-1.5-flash-8b",
    gguf: "Qwen3.5-2B-Q8_0.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.028,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 36,
    label: "Qwen3.5 2B (Fast · Q8)",
    vram: "~2.2 GB",
    hfRepo: "unsloth/Qwen3.5-2B-GGUF",
    hfFilename: "Qwen3.5-2B-Q8_0.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  flash: {
    alias: "gemini-1.5-flash",
    gguf: "Qwen3.5-4B-Q4_K_M.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 40,
    label: "Qwen3.5 4B (Balanced · Q4) ★ DEFAULT",
    vram: "~2.5 GB",
    hfRepo: "unsloth/Qwen3.5-4B-GGUF",
    hfFilename: "Qwen3.5-4B-Q4_K_M.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "ds-r1-1.5b": {
    alias: "deepseek-r1-1.5b",
    gguf: "DeepSeek-R1-Distill-Qwen-2.5-1.5B-Q4_K_M.gguf",
    mmproj: null,
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.018,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 28,
    label: "DeepSeek R1 Distill 1.5B (Reasoning flash · Q4)",
    vram: "~1 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-2.5-1.5B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Qwen-2.5-1.5B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },

  // ── Brain slot models (port 8081) ─────────────────────────────────────────
  brain: {
    alias: "gemini-2.5-pro",
    gguf: "Qwen3.5-9B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.115,
    ctxSize: 131072,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "",
    numLayers: 36,
    label: "Qwen3.5 9B (Thinking · 128k ctx · Q4) ★ DEFAULT",
    vram: "~5.5 GB",
    hfRepo: "unsloth/Qwen3.5-9B-GGUF",
    hfFilename: "Qwen3.5-9B-Q4_K_M.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "ds-r1-7b": {
    alias: "deepseek-r1-7b",
    gguf: "DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.079,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 28,
    label: "DeepSeek R1 Distill 7B (Qwen-2.5 · reasoning · Q4)",
    vram: "~4.5 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "ds-r1-8b": {
    alias: "deepseek-r1-8b",
    gguf: "DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 36,
    label: "DeepSeek R1-0528 8B (Qwen3 · latest R1 · Q4)",
    vram: "~5 GB",
    hfRepo: "unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF",
    hfFilename: "DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "ds-r1-llama-8b": {
    alias: "deepseek-r1-llama-8b",
    gguf: "DeepSeek-R1-Distill-Llama-3-8B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 32,
    label: "DeepSeek R1 Distill 8B (Llama-3 · reasoning · Q4)",
    vram: "~5 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Llama-3-8B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Llama-3-8B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "ds-r1-14b": {
    alias: "deepseek-r1-14b",
    gguf: "DeepSeek-R1-Distill-Qwen-2.5-14B-Q4_K_M.gguf",
    mmproj: null,
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.14,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: "",
    numLayers: 48,
    label: "DeepSeek R1 Distill 14B (Qwen-2.5 · expert · Q4)",
    vram: "~9 GB",
    hfRepo: "unsloth/DeepSeek-R1-Distill-Qwen-2.5-14B-GGUF",
    hfFilename: "DeepSeek-R1-Distill-Qwen-2.5-14B-Q4_K_M.gguf",
    genParams: { temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },

  // ── OCR-VL slot models (port 8083) ────────────────────────────────────────
  "vl-2b": {
    alias: "gemini-vl-2b",
    gguf: "Qwen3-VL-2B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-2B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.028,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 28,
    label: "Qwen3-VL-2B Instruct (OCR · ~2.2 GB · with stack)",
    vram: "~2.2 GB",
    hfRepo: "unsloth/Qwen3-VL-2B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-2B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "vl-2b-think": {
    alias: "gemini-vl-2b-think",
    gguf: "Qwen3-VL-2B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-2B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.028,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 28,
    label: "Qwen3-VL-2B Thinking (OCR · ~2.2 GB · with stack)",
    vram: "~2.2 GB",
    hfRepo: "unsloth/Qwen3-VL-2B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-2B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-4b": {
    alias: "gemini-vl-4b",
    gguf: "Qwen3-VL-4B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-4B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 40,
    label: "Qwen3-VL-4B Instruct (OCR · ~3.5 GB · with stack)",
    vram: "~3.5 GB",
    hfRepo: "unsloth/Qwen3-VL-4B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-4B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "vl-4b-think": {
    alias: "gemini-vl-4b-think",
    gguf: "Qwen3-VL-4B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-4B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 40,
    label: "Qwen3-VL-4B Thinking (OCR · ~3.5 GB · with stack)",
    vram: "~3.5 GB",
    hfRepo: "unsloth/Qwen3-VL-4B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-4B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-8b": {
    alias: "gemini-vl-8b",
    gguf: "Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-8B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 32,
    label: "Qwen3-VL-8B Instruct (OCR · ~5.5 GB · with stack)",
    vram: "~5.5 GB",
    hfRepo: "unsloth/Qwen3-VL-8B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  "vl-8b-think": {
    alias: "gemini-1.5-pro-vision",
    gguf: "Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-8B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.09,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 32,
    label: "Qwen3-VL-8B Thinking (OCR · default · ~5.5 GB) ★ DEFAULT",
    vram: "~5.5 GB",
    hfRepo: "unsloth/Qwen3-VL-8B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-30b": {
    alias: "gemini-vl-30b",
    gguf: "Qwen3-VL-30B-A3B-Thinking-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-30B-A3B-Thinking-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.034,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 94,
    label: "Qwen3-VL-30B-A3B Thinking MoE (OCR · ~18 GB)",
    vram: "~18 GB",
    hfRepo: "unsloth/Qwen3-VL-30B-A3B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-30B-A3B-Thinking-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },
  "vl-30b-instruct": {
    alias: "gemini-vl-30b-instruct",
    gguf: "Qwen3-VL-30B-A3B-Instruct-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-Qwen3-VL-30B-A3B-Instruct-F16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.034,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 256,
    extraFlags: "",
    numLayers: 94,
    label: "Qwen3-VL-30B-A3B Instruct MoE (OCR · ~18 GB)",
    vram: "~18 GB",
    hfRepo: "unsloth/Qwen3-VL-30B-A3B-Instruct-GGUF",
    hfFilename: "Qwen3-VL-30B-A3B-Instruct-UD-Q4_K_XL.gguf",
    genParams: { temperature: 0.7, topP: 0.8, topK: 20, presencePenalty: 1.5 },
  },
  // 32B OCR entries removed — Qwen3-VL-32B is Big Brain mode (port 8081, not OCR slot).
  // Use POST /api/custom/stack-mode { mode: "big_brain" } instead.
  "ocr-2": {
    alias: "gemini-ocr-2",
    gguf: "DeepSeek-OCR-2",
    mmproj: null,
    port: 8083,
    slot: "ocr",
    runtime: "transformers",
    kvGbPerKToken: 0.04,
    ctxSize: 8192,
    modelMaxCtx: 8192,
    batchSize: 256,
    extraFlags: "", // DeepSeek-OCR-2 uses transformers, not llama.cpp
    numLayers: 0, // transformers runtime — -ngl is not applicable
    label: "DeepSeek OCR 2 (Document OCR · ~3.5 GB)",
    vram: "~3.5 GB",
    hfRepo: "unsloth/DeepSeek-OCR-2",
    hfFilename: "",
    genParams: { temperature: 0.0, topP: 1.0, topK: 0, presencePenalty: 0.0 },
  },

  // ── Big Brain mode (port 8081 — absorbs flash+brain) ────────────────────
  "big-brain": {
    alias: "gemini-big-brain",
    gguf: "Qwen3-VL-32B-Thinking-Q4_K_M.gguf",
    mmproj: "mmproj-Qwen3-VL-32B-Thinking-F16.gguf",
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.25,
    ctxSize: 131072,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: "-ngl 45",
    numLayers: 64,
    label: "Qwen3-VL-32B-Thinking (Big Brain · solo · ~20 GB)",
    vram: "~20 GB",
    hfRepo: "unsloth/Qwen3-VL-32B-Thinking-GGUF",
    hfFilename: "Qwen3-VL-32B-Thinking-Q4_K_M.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 0.0 },
  },

  // ── Gemma 4 — Flash slot (port 8082) ────────────────────────────────────
  // E2B is Google's edge/phone model. 4 GB at Q8, 128K ctx, text+image+audio.
  // As a Flash replacement it's comparable in size to Qwen3.5-4B but adds native
  // multimodal capabilities (images and audio in the base/routing slot).
  // Catalog key suffix "-flash" distinguishes it from the OCR-slot entry below.
  "gemma-4-e2b-flash": {
    alias: "gemma-4-e2b-flash",
    gguf: "gemma-4-E2B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E2B-BF16.gguf",
    port: 8082,
    slot: "flash",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.032,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 22,
    label: "Gemma 4 E2B (Flash · Multimodal · 4 GB · text+img+audio)",
    vram: "~4 GB",
    hfRepo: "unsloth/gemma-4-E2B-it-GGUF",
    hfFilename: "gemma-4-E2B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },

  // ── Gemma 4 — Brain slot (port 8081) ─────────────────────────────────────
  // E4B is Google's laptop/desktop model. ~6 GB at Q8, 128K ctx, text+image+audio.
  // As a Brain replacement it sits alongside DS-R1-7B/8B in VRAM footprint but
  // brings true multimodal reasoning (image+audio in the complex/reasoning slot).
  // 69.4% MMLU Pro — stronger than DS-R1-7B (4.5 GB) for multimodal tasks.
  // Catalog key suffix "-brain" distinguishes it from the OCR-slot entry below.
  "gemma-4-e4b-brain": {
    alias: "gemma-4-e4b-brain",
    gguf: "gemma-4-E4B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E4B-BF16.gguf",
    port: 8081,
    slot: "brain",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.064,
    ctxSize: 65536,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 38,
    label: "Gemma 4 E4B (Brain · Multimodal · 6 GB · text+img+audio)",
    vram: "~6 GB",
    hfRepo: "unsloth/gemma-4-E4B-it-GGUF",
    hfFilename: "gemma-4-E4B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },

  // ── Gemma 4 models (port 8083 — OCR/vision slot) ─────────────────────────
  // Multimodal (text + image + audio). Launched on the same port 8083 as all
  // other OCR models — hot-swap via POST /api/custom/swap-slot-model works
  // identically to the Qwen3-VL models.
  //
  // IMPORTANT: Gemma 4 requires --chat-template-kwargs '{"enable_thinking":false}'
  // to prevent unbounded <think> blocks in production. This is stored in extraFlags
  // and injected by swap_slot.sh / start_ocr_slot() at launch time.
  //
  // Do NOT use CUDA 13.2 runtime with Gemma 4 — produces garbled output.
  // Upgrade to CUDA 12.4+ (12.8 recommended).
  "gemma-4-e2b": {
    alias: "gemma-4-e2b",
    gguf: "gemma-4-E2B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E2B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.032,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 22,
    label: "Gemma 4 E2B (Multimodal · 4 GB · 128K ctx)",
    vram: "~4 GB",
    hfRepo: "unsloth/gemma-4-E2B-it-GGUF",
    hfFilename: "gemma-4-E2B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
  "gemma-4-e4b": {
    alias: "gemma-4-e4b",
    gguf: "gemma-4-E4B-it-Q8_0.gguf",
    mmproj: "mmproj-gemma4-E4B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.064,
    ctxSize: 32768,
    modelMaxCtx: 131072,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 38,
    label: "Gemma 4 E4B (Multimodal · 6 GB · 128K ctx)",
    vram: "~6 GB",
    hfRepo: "unsloth/gemma-4-E4B-it-GGUF",
    hfFilename: "gemma-4-E4B-it-Q8_0.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
  "gemma-4-26b": {
    alias: "gemma-4-26b",
    gguf: "gemma-4-26B-A4B-it-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-gemma4-26B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.046,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 46,
    label: "Gemma 4 26B-A4B MoE Vision (18 GB) ★ BEST",
    vram: "~18 GB",
    hfRepo: "unsloth/gemma-4-26B-A4B-it-GGUF",
    hfFilename: "gemma-4-26B-A4B-it-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
  "gemma-4-31b": {
    alias: "gemma-4-31b",
    gguf: "gemma-4-31B-it-UD-Q4_K_XL.gguf",
    mmproj: "mmproj-gemma4-31B-BF16.gguf",
    port: 8083,
    slot: "ocr",
    runtime: "llama-cpp",
    kvGbPerKToken: 0.11,
    ctxSize: 32768,
    modelMaxCtx: 262144,
    batchSize: 512,
    extraFlags: '--chat-template-kwargs {"enable_thinking":false}',
    numLayers: 62,
    label: "Gemma 4 31B Dense Vision (20 GB)",
    vram: "~20 GB",
    hfRepo: "unsloth/gemma-4-31B-it-GGUF",
    hfFilename: "gemma-4-31B-it-UD-Q4_K_XL.gguf",
    genParams: { temperature: 1.0, topP: 0.95, topK: 64, presencePenalty: 0.0 },
  },
};

/**
 * Legacy alias remapping — translates old/deprecated aliases to current catalog keys.
 * Applied in resolveSwapModel() before any other resolution step.
 */
export const LEGACY_ALIAS_REMAP: Record<string, string> = {
  "gemini-1.5-pro": "ds-r1-14b",
  "gemini-vl-32b": "big-brain",
  "gemini-big-brain": "big-brain",
};

/**
 * Resolves a model alias or catalog key to its SlotModelSpec.
 *
 * Resolution order:
 *  1. Direct catalog key match  ("vl-8b-think", "brain", "flash-2b")
 *  2. Exact alias match         ("gemini-1.5-pro-vision", "deepseek-r1-8b")
 *  3. Port-based fallback       — for Gemini routing aliases that exist in
 *     LOCAL_ROUTER_PORTS but have no dedicated catalog entry
 *     (e.g. "gemini-2.5-pro-preview", "gemini-2.5-flash", "gemini-1.5-pro-latest").
 *     Returns the ★ DEFAULT model for the target port so the correct GGUF is loaded.
 *
 * NOTE: The old partial-match ("substring contains") was intentionally removed.
 *   It caused false positives: "gemini-2.5-flash-lite".includes("gemini-2.5-flash") = true
 *   would resolve "gemini-2.5-flash" to the 0.8B model instead of the 4B default.
 */
export function resolveSwapModel(modelKey: string): SlotModelSpec | null {
  // 0. Legacy alias remap — translate deprecated aliases to current catalog keys
  const remapped = LEGACY_ALIAS_REMAP[modelKey];
  if (remapped) modelKey = remapped;

  // 1. Direct catalog key match
  if (MODEL_SWAP_CATALOG[modelKey]) return MODEL_SWAP_CATALOG[modelKey];

  // 2. Exact alias match
  for (const spec of Object.values(MODEL_SWAP_CATALOG)) {
    if (spec.alias === modelKey) return spec;
  }

  // 3. Port-based fallback — for recognized routing aliases with no catalog entry.
  //    Looks up the port from LOCAL_ROUTER_PORTS, then finds the ★ DEFAULT entry
  //    for that port so the correct GGUF filename is returned.
  const targetPort = LOCAL_ROUTER_PORTS[modelKey];
  if (targetPort !== undefined) {
    const candidates = Object.values(MODEL_SWAP_CATALOG).filter((s) => s.port === targetPort);
    // Prefer the slot's ★ DEFAULT entry; fall back to the first candidate for the port.
    return candidates.find((s) => s.label.includes("★")) ?? candidates[0] ?? null;
  }

  return null;
}

/**
 * Returns the human-readable label for a given GGUF filename.
 * Looks up MODEL_SWAP_CATALOG by exact GGUF match — correctly shows which
 * model is actually loaded, not just the first alias registered on the port.
 * Falls back to alias-based LOCAL_MODEL_DISPLAY_NAMES, then the raw filename.
 */
export function getDisplayNameForGguf(gguf: string, fallbackAlias?: string): string {
  for (const spec of Object.values(MODEL_SWAP_CATALOG)) {
    if (spec.gguf === gguf) return spec.label;
  }
  if (fallbackAlias) return LOCAL_MODEL_DISPLAY_NAMES[fallbackAlias] ?? fallbackAlias;
  return gguf;
}

/**
 * Returns the context window size for a given model alias/key.
 * Checks MODEL_SWAP_CATALOG via resolveSwapModel; returns undefined for
 * unrecognized (cloud) models — caller should use a sensible default.
 */
export function getModelContextSize(model: string): number | undefined {
  const spec = resolveSwapModel(model);
  return spec?.ctxSize;
}

/**
 * Returns the model architecture's maximum supported context window.
 * Used by the UI to set the upper bound of the context slider.
 * Returns undefined for unrecognized (cloud) models.
 */
export function getModelMaxContext(model: string): number | undefined {
  const spec = resolveSwapModel(model);
  return spec?.modelMaxCtx;
}

/**
 * Returns a safe max_tokens value for a given model, scaled to its context window.
 *
 * For local models: returns min(ctxSize * fraction, budget).
 * For cloud models (not in catalog): returns the budget directly.
 *
 * @param model   Model alias or catalog key (e.g. "gemini-2.5-pro", "flash-0.8b")
 * @param task    "chat" (25% of context) | "ingestion" (50% of context)
 * @param budget  Hard cap — never exceed this value (default: 4096 for chat, 16384 for ingestion)
 */

// ─────────────────────────────────────────────────────────────────────────────
// GEMMA 4 DETECTION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true if the alias belongs to the Gemma 4 family.
 * Used by IngestionEngine to suppress thinking blocks at the request level via
 * `chat_template_kwargs: { enable_thinking: false }` before falling back to
 * stripThinkingBlocks() for safety.
 *
 * Uses a prefix check rather than a fixed Set so that any future Gemma 4 variant
 * (e.g. "gemma-4-e2b-flash", "gemma-4-e4b-brain", "gemma-4-72b") is matched
 * automatically without needing to update this function.
 */
export function isGemma4Alias(alias: string): boolean {
  return alias.toLowerCase().startsWith("gemma-4-");
}

/**
 * Returns true when the model alias is known to be a thinking-capable model that
 * MAY emit <think>...</think> or <|channel>thought...<channel|> blocks.
 *
 * Sending `chat_template_kwargs: { enable_thinking: false }` in the request body
 * is the preferred hard-disable — but it only works when the running llama-server
 * version supports the parameter. As a belt-and-suspenders strategy:
 *
 *   1. Always include `/no_think` in the user message (soft hint, works on all versions).
 *   2. Always send `chat_template_kwargs: { enable_thinking: false }` (hard disable
 *      for llama.cpp ≥ b3760 and all Unsloth-exported GGUFs with thinking templates).
 *   3. stripThinkingBlocks() post-processes the output as the last line of defence.
 *
 * Model families covered:
 *   Gemma 4 (all variants)          → <|channel>thought...<channel|>
 *   Qwen3-VL Thinking variants      → <think>...</think>
 *   Qwen3.5 Brain/complex variants  → <think>...</think>
 *   DeepSeek-R1 Distill models      → <think>...</think>
 *
 * This helper is INFORMATIONAL — the IngestionEngine unconditionally sends
 * chat_template_kwargs to all local models so non-thinking models silently ignore it.
 */
export function needsThinkingDisable(alias: string): boolean {
  if (isGemma4Alias(alias)) return true;
  const a = alias.toLowerCase();
  // Qwen3-VL thinking variants (suffix "-think") + default OCR + 30B thinking
  if (a.includes("-think") || a === "gemini-1.5-pro-vision" || a === "gemini-vl-30b") return true;
  // Qwen3.5 brain/complex (always thinking-capable)
  if (a === "gemini-2.5-pro" || a === "gemini-2.5-pro-preview") return true;
  // DeepSeek-R1 Distill (all reasoning models)
  if (a.startsWith("deepseek-r1-")) return true;
  // Big Brain (Qwen3-VL-32B Thinking)
  if (a === "gemini-big-brain") return true;
  return false;
}

export function getMaxOutputTokens(
  model: string,
  task: "chat" | "ingestion" = "chat",
  budget?: number,
  /** Approximate raw byte size of the input — enables size-aware token budget scaling for ingestion. */
  inputByteHint?: number,
): number {
  // ── Size-aware ingestion budget: scale output tokens to input size ────────
  // Prevents vision models from spending 3+ minutes exhausting 16K token budgets
  // on tiny files that need <2K tokens of JSON output.
  let effectiveBudget = budget;
  if (task === "ingestion" && inputByteHint !== undefined) {
    if (inputByteHint < 5_120) {
      // < 5 KB → 4K. A single dense page (price list, KPI table) can need more
      // JSON than the page size suggests: at 2K the Piani/listino PDF was cut
      // mid-array and every record was lost (finish_reason=length).
      effectiveBudget = Math.min(budget ?? 16384, 4096); // < 5 KB    → 4K
    } else if (inputByteHint < 20_480) {
      // 5–20 KB (e.g. a 13 KB staff-profile .txt):
      //   Brain (9B) at ~80 t/s: 6144 tokens ≈ 77s max wait.
      //   Conversation mode uses Brain — cap tighter to avoid 2-minute waits.
      //   Rich JSON for a 13 KB doc rarely exceeds 4K tokens; 6144 leaves headroom.
      //   If thinking leaks through (old llama-server), finish_reason=length is logged.
      //   Reverted from 12288 → 6144 per plan_majorIssues.md Issue 8.
      effectiveBudget = Math.min(budget ?? 16384, 6144); // 5–20 KB   → 6K
    } else if (inputByteHint < 102_400) {
      // 20–100 KB: raised from 12288 → 16384 (use the full default budget).
      effectiveBudget = Math.min(budget ?? 16384, 16384); // 20–100 KB → 16K
    }
    // > 100 KB: keep the full budget (default path below)
  }

  const defaultBudget = task === "chat" ? 4096 : 16384;
  const cap = effectiveBudget ?? defaultBudget;
  const ctxSize = getModelContextSize(model);
  if (ctxSize === undefined) {
    // Cloud model or unrecognized — use the full budget
    return cap;
  }
  // Reserve a fraction of the context for output:
  //   chat: 25% (leave 75% for system + history + retrieved records)
  //   ingestion: 50% (extraction output can be large)
  const fraction = task === "chat" ? 0.25 : 0.5;
  return Math.min(Math.floor(ctxSize * fraction), cap);
}

/** Returns catalog entries for a specific slot, grouped for the UI. */
export function getSlotCatalog(slot: SlotType): Record<string, SlotModelSpec> {
  const result: Record<string, SlotModelSpec> = {};
  for (const [key, spec] of Object.entries(MODEL_SWAP_CATALOG)) {
    if (spec.slot === slot) result[key] = spec;
  }
  return result;
}
