/**
 * Thinking-block detection: which aliases may emit <think>…</think> and must
 * be sent `enable_thinking: false`.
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
