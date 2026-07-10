/**
 * The one rule for the local inference endpoint.
 *
 * Every local LLM call has to answer two questions: which server do we talk
 * to, and with which credential. Two code paths used to answer them
 * separately and they drifted — the chat read the configured base from the
 * tenant settings, while the ingestion treated the same base as a multi-slot
 * router and derived slot ports from it. A configured single-model server was
 * therefore reachable for the chat and unreachable for the ingestion.
 *
 * This module is the single answer. It is pure: tenant settings and the
 * environment in, one endpoint out. Nothing here performs I/O, so every caller
 * reaches the same conclusion.
 */

import { LOCAL_CONFIG } from "./modes";

/**
 * The slots a multi-slot router serves, and the ports they live on.
 *
 * The numbers are the router's own — `local-ai/temp_router.py` probes exactly
 * these three ports — so they are defined once here and referenced by name
 * everywhere else instead of being spelled out as literals.
 */
export const LOCAL_SLOTS = {
  brain: 8081,
  flash: 8082,
  ocr: 8083,
} as const;

export type LocalSlot = keyof typeof LOCAL_SLOTS;

/**
 * Every slot name, in a form that can be iterated without a cast.
 */
export const LOCAL_SLOT_NAMES: readonly LocalSlot[] = ["brain", "flash", "ocr"];

/**
 * The keys the router uses to report per-slot readiness on `/health`.
 *
 * The router answers `{"flash_8082": true, "brain_8081": false, "ocr_8083": true}`.
 * A server that is not a router answers `{"status": "ok"}` — no slot keys at
 * all, which is how the two are told apart.
 */
export const LOCAL_SLOT_HEALTH_KEYS: Record<LocalSlot, string> = {
  brain: `brain_${LOCAL_SLOTS.brain}`,
  flash: `flash_${LOCAL_SLOTS.flash}`,
  ocr: `ocr_${LOCAL_SLOTS.ocr}`,
};

// Local temp_router port map — Gemini model IDs ONLY.
// These MUST match the --alias values used in start_agents.sh.
// No GPT/OpenAI aliases: the backend sends Gemini names natively;
// introducing GPT names here would corrupt the model field and degrade quality.
export const LOCAL_ROUTER_PORTS: Record<string, number> = {
  // Flash slot → port 8082 (fast model, no thinking, short ctx)
  "gemini-1.5-flash": LOCAL_SLOTS.flash,
  "gemini-1.5-flash-8b": LOCAL_SLOTS.flash,
  "gemini-2.0-flash": LOCAL_SLOTS.flash,
  "gemini-2.0-flash-lite": LOCAL_SLOTS.flash,
  "gemini-2.5-flash": LOCAL_SLOTS.flash,
  "gemini-2.5-flash-lite": LOCAL_SLOTS.flash,
  // Flash alt — DeepSeek-R1 Distill (reasoning at flash speed)
  "deepseek-r1-1.5b": LOCAL_SLOTS.flash, // DeepSeek-R1-Distill-Qwen-2.5-1.5B
  // Brain slot → port 8081 (Qwen3.5-9B conversation | Qwen3-VL-32B big brain)
  "gemini-1.5-pro": LOCAL_SLOTS.brain,
  "gemini-1.5-pro-latest": LOCAL_SLOTS.brain,
  "gemini-2.5-pro": LOCAL_SLOTS.brain,
  "gemini-2.5-pro-preview": LOCAL_SLOTS.brain,
  // Brain alt — DeepSeek-R1 Distill models
  "deepseek-r1-7b": LOCAL_SLOTS.brain, // DeepSeek-R1-Distill-Qwen-2.5-7B
  "deepseek-r1-8b": LOCAL_SLOTS.brain, // DeepSeek-R1-0528-Qwen3-8B (latest)
  "deepseek-r1-llama-8b": LOCAL_SLOTS.brain, // DeepSeek-R1-Distill-Llama-3-8B
  "deepseek-r1-14b": LOCAL_SLOTS.brain, // DeepSeek-R1-Distill-Qwen-2.5-14B
  // Big Brain — also on 8081 (when big_brain mode loaded, all aliases served there)
  "gemini-big-brain": LOCAL_SLOTS.brain,
  // OCR slot → port 8083 (Qwen3-VL-8B-Thinking via llama-server --mmproj, permanent)
  "gemini-1.5-pro-vision": LOCAL_SLOTS.ocr, // default OCR alias (Qwen3-VL-8B-Thinking)
  // Qwen3-VL size variants — all route to :8083.
  // Physical model served = whatever GGUF was loaded at startup or swapped via API.
  // Hot-swap: POST /api/custom/swap-slot-model { slot: "ocr", model: "<alias>" }
  "gemini-vl-2b": LOCAL_SLOTS.ocr, // Qwen3-VL-2B Instruct
  "gemini-vl-2b-think": LOCAL_SLOTS.ocr, // Qwen3-VL-2B Thinking
  "gemini-vl-4b": LOCAL_SLOTS.ocr, // Qwen3-VL-4B Instruct
  "gemini-vl-4b-think": LOCAL_SLOTS.ocr, // Qwen3-VL-4B Thinking
  "gemini-vl-8b": LOCAL_SLOTS.ocr, // Qwen3-VL-8B Instruct
  "gemini-vl-30b": LOCAL_SLOTS.ocr, // Qwen3-VL-30B-A3B Thinking (solo OCR)
  "gemini-vl-30b-instruct": LOCAL_SLOTS.ocr, // Qwen3-VL-30B-A3B Instruct (solo OCR)
  // 32B OCR entries removed — use Big Brain (gemini-big-brain on :8081) instead
  // OCR slot alt (port 8083) — DeepSeek-OCR-2, offloaded on demand for ingestion
  "gemini-ocr-2": LOCAL_SLOTS.ocr,
  // ── Gemma 4 — spread across slots exactly like every other model family ──────
  //
  // OCR slot (8083) — multimodal vision aliases (text + image + audio, requires --mmproj):
  //   Configure as LOCAL_OCR_MODEL in Settings → Extraction Model.
  "gemma-4-e2b": LOCAL_SLOTS.ocr, // Gemma-4-E2B-it  Q8  ~4 GB   128K ctx
  "gemma-4-e4b": LOCAL_SLOTS.ocr, // Gemma-4-E4B-it  Q8  ~6 GB   128K ctx
  "gemma-4-26b": LOCAL_SLOTS.ocr, // Gemma-4-26B-A4B UD-Q4 ~18 GB 256K ctx MoE
  "gemma-4-31b": LOCAL_SLOTS.ocr, // Gemma-4-31B-it  UD-Q4 ~20 GB 256K ctx
  // Flash slot (8082) — E2B as a fast text-only model (no --mmproj needed):
  //   Configure as LOCAL_BASE_MODEL in Settings → Processing Model.
  "gemma-4-e2b-flash": LOCAL_SLOTS.flash, // Gemma-4-E2B as Flash replacement
  // Brain slot (8081) — E4B as a thinking text model (no --mmproj needed):
  //   Configure as LOCAL_COMPLEX_MODEL in Settings → Complex Model.
  "gemma-4-e4b-brain": LOCAL_SLOTS.brain, // Gemma-4-E4B as Brain replacement
};

/** Where a resolved value came from. */
export type EndpointSource = "settings" | "environment" | "default";

/**
 * The local endpoint the tenant's settings point at, and the credential it is
 * called with.
 */
export interface LocalEndpoint {
  /** The normalised `/v1` base — no trailing slash, no `/chat/completions`. */
  base: string;
  /** The chat-completions URL every local call is made with. */
  url: string;
  /** The credential the endpoint is called with. */
  apiKey: string;
  /** Where the base came from. */
  source: EndpointSource;
  /** Where the credential came from. */
  keySource: EndpointSource;
}

/**
 * Normalises a configured base into the `/v1` form every OpenAI-compatible
 * server exposes.
 *
 * A base may arrive with a trailing slash, or already carrying the
 * `/chat/completions` suffix, or as a bare origin; all three mean the same
 * server and must resolve to the same URL.
 */
export function normaliseLocalBase(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** A non-empty string, or undefined — the shape every lookup here expects. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Resolves the local endpoint from the tenant's settings.
 *
 * The base is the tenant's own `LOCAL_MODEL_API_BASE`, then its
 * `MODEL_API_BASE`, then the environment, then the built-in default — a tenant
 * that configures an endpoint is never second-guessed.
 *
 * The credential follows the same spirit: the tenant's `API_KEYS.local_api_key`
 * first, then the environment's `LOCAL_API_KEY`, then the tenant's
 * `LOCAL_API_KEY`, and only then the dummy the legacy router ignored.
 *
 * `source` and `keySource` say which of the three supplied each value, so the
 * settings screen can show what is actually in force instead of silently
 * substituting the environment.
 */
export function resolveLocalEndpoint(settings?: Record<string, unknown>): LocalEndpoint {
  const apiKeys = (settings?.API_KEYS as Record<string, string>) || {};

  const tenantBase = nonEmpty(settings?.LOCAL_MODEL_API_BASE) ?? nonEmpty(settings?.MODEL_API_BASE);
  const envBase = nonEmpty(process.env.LOCAL_MODEL_API_BASE);

  const source: EndpointSource =
    tenantBase !== undefined ? "settings" : envBase !== undefined ? "environment" : "default";
  const base = normaliseLocalBase(tenantBase ?? envBase ?? LOCAL_CONFIG.MODEL_API_BASE);

  const tenantKey = nonEmpty(apiKeys.local_api_key);
  const envKey = nonEmpty(process.env.LOCAL_API_KEY);
  const settingsKey = nonEmpty(settings?.LOCAL_API_KEY);

  const keySource: EndpointSource =
    tenantKey !== undefined
      ? "settings"
      : envKey !== undefined
        ? "environment"
        : settingsKey !== undefined
          ? "settings"
          : "default";
  const apiKey = tenantKey ?? envKey ?? settingsKey ?? LOCAL_CONFIG.API_KEY;

  return { base, url: `${base}/chat/completions`, apiKey, source, keySource };
}

/**
 * The health URL of a local endpoint.
 *
 * Both the router and llama-server answer `/health` on the origin — the router
 * with its per-slot report, llama-server with `{"status": "ok"}`.
 */
export function healthUrl(base: string): string {
  try {
    const url = new URL(base);
    url.pathname = "/health";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return base.replace(/\/+$/, "").replace(/\/v1$/, "") + "/health";
  }
}
