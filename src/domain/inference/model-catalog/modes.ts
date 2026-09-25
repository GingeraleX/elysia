/**
 * Processing modes and their default LLM configuration.
 *
 * A mode picks the whole provider/model/base triple; the tenant settings layer
 * overrides any single field on top of these defaults.
 */

export const PROCESSING_MODES = ["cloud", "local"] as const;

export type ProcessingMode = (typeof PROCESSING_MODES)[number];

/** Runtime narrowing for a processing mode crossing a request boundary. */
export function isProcessingMode(value: unknown): value is ProcessingMode {
  return typeof value === "string" && PROCESSING_MODES.some((mode) => mode === value);
}

// ─────────────────────────────────────────────────
// FROM config.py: LOCAL_CONFIG / ONLINE_CONFIG
// ─────────────────────────────────────────────────
export const LOCAL_CONFIG = {
  BASE_MODEL: "gemini-1.5-flash", // → port 8082 → Qwen3-4B (balanced default)
  COMPLEX_MODEL: "gemini-2.5-pro", // → port 8081 → Qwen3.5-9B (new brain default)
  BASE_PROVIDER: "local",
  COMPLEX_PROVIDER: "local",
  // Deployment truth first: LOCAL_MODEL_API_BASE is where this install's router /
  // gatekeeper actually lives. Port 8189 is gpu_gatekeeper.py — it forwards to
  // llama :8190 and parks a request until the arbiter has given the card to the
  // llm tenant. The old :8090 temp_router no longer exists anywhere, so it is
  // not the fallback either. The config layer's default reads this same value
  // (see `domain/config/defaults.ts`), so there is one default base, not two.
  MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE || "http://127.0.0.1:8189/v1",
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

/** Returns the config defaults for a given processing mode. */
export function getDefaultConfigForMode(mode: ProcessingMode) {
  return mode === "local" ? LOCAL_CONFIG : ONLINE_CONFIG;
}
