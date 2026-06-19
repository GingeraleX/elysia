/**
 * Human-readable model labels. LOCAL_MODEL_DISPLAY_NAMES wins over
 * MODEL_DISPLAY_NAMES for the local provider — the same id ("gemini-2.5-pro")
 * is two different models depending on where it runs.
 */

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
