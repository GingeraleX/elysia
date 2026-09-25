/**
 * Default config factories for the three configuration shapes.
 *
 * The SHAPES live in `@enviria/contracts` (`packages/contracts/src/config.ts`):
 * the frontend receives exactly these objects, so a type declared here and again
 * there drifted the moment one side gained a key. What stays here is the only
 * thing the frontend cannot own — the server-side defaults, which read the
 * environment.
 */

import type { BackendConfig, FrontendConfig, Settings } from "@enviria/contracts";
import { TIMEOUT_BOUNDS } from "@enviria/contracts";
import { isProcessingMode, LOCAL_CONFIG } from "../inference/model-catalog/modes";

export type { BackendConfig, FrontendConfig, Settings };

export function defaultSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    API_KEYS: {},
    BASE_MODEL: process.env.BASE_MODEL || null,
    BASE_PROVIDER: process.env.BASE_PROVIDER || null,
    COMPLEX_MODEL: process.env.COMPLEX_MODEL || null,
    COMPLEX_PROVIDER: process.env.COMPLEX_PROVIDER || null,
    // Default cloud config = the Arcanode gateway. "auto" is its routing alias,
    // so the default stays valid as upstreams change.
    CLOUD_BASE_PROVIDER: process.env.CLOUD_BASE_PROVIDER || "arcanode",
    CLOUD_BASE_MODEL: process.env.CLOUD_BASE_MODEL || "auto",
    CLOUD_COMPLEX_PROVIDER: process.env.CLOUD_COMPLEX_PROVIDER || "arcanode",
    CLOUD_COMPLEX_MODEL: process.env.CLOUD_COMPLEX_MODEL || "auto",
    LOCAL_BASE_PROVIDER: process.env.LOCAL_BASE_PROVIDER || "local",
    LOCAL_BASE_MODEL: process.env.LOCAL_BASE_MODEL || "qwen3.8-27b-mtp",
    LOCAL_COMPLEX_PROVIDER: process.env.LOCAL_COMPLEX_PROVIDER || "local",
    // One llama-server serves both tiers on c01, so base and complex point at the
    // same alias. The gatekeeper never reads this field — it is a label.
    LOCAL_COMPLEX_MODEL: process.env.LOCAL_COMPLEX_MODEL || "qwen3.8-27b-mtp",
    // Port 8189 is gpu_gatekeeper.py: it forwards to llama :8190 and parks a
    // request until the arbiter has given the card to the llm tenant. The old
    // :8090 temp_router no longer exists anywhere. The fallback is the domain's
    // own constant, so the config layer and the endpoint rule name one base.
    LOCAL_MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE || LOCAL_CONFIG.MODEL_API_BASE,
    // Ingestion / Embedding defaults
    CLOUD_EMBED_PROVIDER: process.env.CLOUD_EMBED_PROVIDER || "gemini",
    CLOUD_EMBED_MODEL: process.env.CLOUD_EMBED_MODEL || "gemini-embedding-001",
    LOCAL_EMBED_PROVIDER: process.env.LOCAL_EMBED_PROVIDER || "xenova",
    LOCAL_EMBED_MODEL: process.env.LOCAL_EMBED_MODEL || "Xenova/all-MiniLM-L6-v2",
    CLOUD_OCR_MODEL: process.env.CLOUD_OCR_MODEL || null, // null = use CLOUD_COMPLEX_MODEL
    LOCAL_OCR_MODEL: process.env.LOCAL_OCR_MODEL || null, // null = use LOCAL_COMPLEX_MODEL
    // Re-ranking is opt-in: it costs one extra call per collection per turn,
    // so null means the hybrid order stands.
    CLOUD_RERANK_MODEL: process.env.CLOUD_RERANK_MODEL || null,
    LOCAL_RERANK_MODEL: process.env.LOCAL_RERANK_MODEL || null,
    // Narrowed, not asserted: a misconfigured PROCESSING_MODE used to survive
    // the cast and reach the provider resolution as a third, unknown mode.
    PROCESSING_MODE: isProcessingMode(process.env.PROCESSING_MODE)
      ? process.env.PROCESSING_MODE
      : "cloud",
    // The sidebar's local/cloud switch is shown unless the tenant turns it off.
    SHOW_MODE_SWITCH: true,
    WCD_URL: process.env.WCD_URL || process.env.WEAVIATE_URL || "",
    WCD_API_KEY: process.env.WCD_API_KEY || process.env.WEAVIATE_API_KEY || "",
    WEAVIATE_IS_LOCAL:
      process.env.WEAVIATE_IS_LOCAL === "true" || process.env.WEAVIATE_IS_LOCAL === "True",
    WEAVIATE_IS_CUSTOM: false,
    LOCAL_WEAVIATE_PORT: parseInt(process.env.LOCAL_WEAVIATE_PORT || "8080"),
    LOCAL_WEAVIATE_GRPC_PORT: parseInt(process.env.LOCAL_WEAVIATE_GRPC_PORT || "50051"),
    CUSTOM_HTTP_HOST: "",
    CUSTOM_HTTP_PORT: 80,
    CUSTOM_HTTP_SECURE: false,
    CUSTOM_GRPC_HOST: "",
    CUSTOM_GRPC_PORT: 50051,
    CUSTOM_GRPC_SECURE: false,
    MODEL_API_BASE: process.env.MODEL_API_BASE || null,
    SETTINGS_ID: String(Math.floor(Math.random() * 900000000000000) + 100000000000000),
    USE_FEEDBACK: false,
    // Thinking capture is opt-in: it costs tokens and latency, and the raw
    // chain of thought can hold the tenant's own documents.
    BASE_USE_REASONING: false,
    COMPLEX_USE_REASONING: false,
    LOGGING_LEVEL: "INFO",
    LOGGING_LEVEL_INT: 20,
    ...overrides,
  };
}

export function defaultBackendConfig(
  id: string,
  overrides: Partial<BackendConfig> = {},
): BackendConfig {
  return {
    id,
    name: "New Config",
    style: "Informative, polite and friendly.",
    agent_description:
      "You search and query Weaviate to satisfy the user's query, providing a concise summary of the results.",
    end_goal:
      "You have satisfied the user's query, and provided a concise summary of the results. " +
      "Or, you have exhausted all options available, or asked the user for clarification.",
    branch_initialisation: "one_branch",
    settings: defaultSettings(),
    ...overrides,
  };
}

export function defaultFrontendConfig(overrides: Partial<FrontendConfig> = {}): FrontendConfig {
  return {
    save_trees_to_weaviate: true,
    save_configs_to_weaviate: true,
    // The search walk gets 100 s and a request 300 s. Both used to be far
    // lower: the walk was cut at 300 s only for the tenant's own sake, while a
    // request died at 30 s — less than one online model call, so a slow
    // provider surfaced as a dead request rather than a slow answer.
    tree_timeout: parseInt(process.env.TREE_TIMEOUT || "100000"),
    client_timeout: parseInt(process.env.CLIENT_TIMEOUT || "300000"),
    save_location_weaviate_is_local:
      process.env.WEAVIATE_IS_LOCAL === "true" || process.env.WEAVIATE_IS_LOCAL === "True",
    save_location_weaviate_is_custom: false,
    save_location_wcd_url: process.env.WCD_URL || process.env.WEAVIATE_URL || "",
    save_location_wcd_api_key: process.env.WCD_API_KEY || process.env.WEAVIATE_API_KEY || "",
    save_location_local_weaviate_port: parseInt(process.env.LOCAL_WEAVIATE_PORT || "8080"),
    save_location_local_weaviate_grpc_port: parseInt(
      process.env.LOCAL_WEAVIATE_GRPC_PORT || "50051",
    ),
    save_location_custom_http_host: "",
    save_location_custom_http_port: 80,
    save_location_custom_http_secure: false,
    save_location_custom_grpc_host: "",
    save_location_custom_grpc_port: 50051,
    save_location_custom_grpc_secure: false,
    ...overrides,
  };
}

/**
 * The walk's deadline, as the tenant's saved value states it.
 *
 * The stored number is milliseconds — the unit the frontend writes and the
 * bounds in `@enviria/contracts` describe. A row written before that unit
 * settled holds seconds, and a value the write path refuses (anything under a
 * second) ends the walk before it begins: the production guest's turn died
 * with "the search took too long" after ten milliseconds of walking.
 *
 * So a value outside the bounds is not honoured. Under the minimum the
 * deployment's own default takes its place; above the maximum the maximum
 * does, because a tenant that asked for longer still gets as long as the
 * product allows.
 */
export function resolveTreeTimeoutMs(stored: unknown): number {
  const fallback = defaultFrontendConfig().tree_timeout;
  if (typeof stored !== "number" || !Number.isFinite(stored)) return fallback;
  const { minimum, maximum } = TIMEOUT_BOUNDS.tree_timeout;
  if (stored < minimum) return fallback;
  if (stored > maximum) return maximum;
  return stored;
}

export function checkSettings(settings: Settings) {
  const isCloud = (settings.PROCESSING_MODE || "cloud") === "cloud";
  const baseProvider = isCloud ? settings.CLOUD_BASE_PROVIDER : settings.LOCAL_BASE_PROVIDER;
  const baseModel = isCloud ? settings.CLOUD_BASE_MODEL : settings.LOCAL_BASE_MODEL;
  const complexProvider = isCloud
    ? settings.CLOUD_COMPLEX_PROVIDER
    : settings.LOCAL_COMPLEX_PROVIDER;
  const complexModel = isCloud ? settings.CLOUD_COMPLEX_MODEL : settings.LOCAL_COMPLEX_MODEL;

  return {
    base_model: baseModel != null && baseModel !== "",
    base_provider: baseProvider != null && baseProvider !== "",
    complex_model: complexModel != null && complexModel !== "",
    complex_provider: complexProvider != null && complexProvider !== "",
    wcd_url:
      settings.WEAVIATE_IS_LOCAL ||
      settings.WEAVIATE_IS_CUSTOM ||
      (settings.WCD_URL != null && settings.WCD_URL !== ""),
    wcd_api_key:
      settings.WEAVIATE_IS_LOCAL ||
      settings.WEAVIATE_IS_CUSTOM ||
      (settings.WCD_API_KEY != null && settings.WCD_API_KEY !== ""),
  };
}
