/**
 * Provider maps — the static answer to "which provider does this key unlock,
 * and which models does that provider serve?". Port of config.py.
 */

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
