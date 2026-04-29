/**
 * Default config factories matching the Python backend's Config/Settings/FrontendConfig shape.
 * The frontend's BackendConfig and FrontendConfig types must match exactly.
 */

export interface Settings {
  API_KEYS: Record<string, string>;
  // Active model (reflects the current mode's selection)
  BASE_MODEL: string | null;
  BASE_PROVIDER: string | null;
  COMPLEX_MODEL: string | null;
  COMPLEX_PROVIDER: string | null;
  // Per-mode model config — Cloud
  CLOUD_BASE_PROVIDER: string | null;
  CLOUD_BASE_MODEL: string | null;
  CLOUD_COMPLEX_PROVIDER: string | null;
  CLOUD_COMPLEX_MODEL: string | null;
  // Per-mode model config — Local
  LOCAL_BASE_PROVIDER: string | null;
  LOCAL_BASE_MODEL: string | null;
  LOCAL_COMPLEX_PROVIDER: string | null;
  LOCAL_COMPLEX_MODEL: string | null;
  LOCAL_MODEL_API_BASE: string | null;
  // Ingestion / Embedding model config
  CLOUD_EMBED_PROVIDER: string | null;
  CLOUD_EMBED_MODEL: string | null;
  LOCAL_EMBED_PROVIDER: string | null;
  LOCAL_EMBED_MODEL: string | null;
  /** Cloud extraction/OCR model — overrides CLOUD_COMPLEX_MODEL for ingestion only. null = use CLOUD_COMPLEX_MODEL */
  CLOUD_OCR_MODEL: string | null;
  /** Local extraction/OCR model — overrides LOCAL_COMPLEX_MODEL for ingestion only. null = use LOCAL_COMPLEX_MODEL */
  LOCAL_OCR_MODEL: string | null;
  /**
   * Raw-turn audit (raw prompt, provider/model, raw response) for this tenant.
   * Absent or false means disabled, which is the default: the semantic trace is
   * still emitted to everyone, but the raw material is neither buffered nor
   * served. Nothing here is ever persisted — see services/rawAudit.
   */
  RAW_AUDIT_ENABLED?: boolean;
  // Processing mode
  PROCESSING_MODE: "cloud" | "local";
  WCD_URL: string;
  WCD_API_KEY: string;
  WEAVIATE_IS_LOCAL: boolean;
  WEAVIATE_IS_CUSTOM: boolean;
  LOCAL_WEAVIATE_PORT: number;
  LOCAL_WEAVIATE_GRPC_PORT: number;
  CUSTOM_HTTP_HOST: string;
  CUSTOM_HTTP_PORT: number;
  CUSTOM_HTTP_SECURE: boolean;
  CUSTOM_GRPC_HOST: string;
  CUSTOM_GRPC_PORT: number;
  CUSTOM_GRPC_SECURE: boolean;
  MODEL_API_BASE: string | null;
  SETTINGS_ID: string;
  USE_FEEDBACK: boolean;
  BASE_USE_REASONING: boolean;
  COMPLEX_USE_REASONING: boolean;
  LOGGING_LEVEL: string;
  LOGGING_LEVEL_INT: number;
}

export interface BackendConfig {
  id: string;
  name: string;
  style: string;
  agent_description: string;
  end_goal: string;
  branch_initialisation: string;
  settings: Settings;
}

export interface FrontendConfig {
  save_trees_to_weaviate: boolean;
  save_configs_to_weaviate: boolean;
  tree_timeout: number;
  client_timeout: number;
  save_location_weaviate_is_local: boolean;
  save_location_weaviate_is_custom: boolean;
  save_location_wcd_url: string;
  save_location_wcd_api_key: string;
  save_location_local_weaviate_port: number;
  save_location_local_weaviate_grpc_port: number;
  save_location_custom_http_host: string;
  save_location_custom_http_port: number;
  save_location_custom_http_secure: boolean;
  save_location_custom_grpc_host: string;
  save_location_custom_grpc_port: number;
  save_location_custom_grpc_secure: boolean;
}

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
    // :8090 temp_router no longer exists anywhere.
    LOCAL_MODEL_API_BASE: process.env.LOCAL_MODEL_API_BASE || "http://127.0.0.1:8189/v1",
    // Ingestion / Embedding defaults
    CLOUD_EMBED_PROVIDER: process.env.CLOUD_EMBED_PROVIDER || "gemini",
    CLOUD_EMBED_MODEL: process.env.CLOUD_EMBED_MODEL || "gemini-embedding-001",
    LOCAL_EMBED_PROVIDER: process.env.LOCAL_EMBED_PROVIDER || "xenova",
    LOCAL_EMBED_MODEL: process.env.LOCAL_EMBED_MODEL || "Xenova/all-MiniLM-L6-v2",
    CLOUD_OCR_MODEL: process.env.CLOUD_OCR_MODEL || null, // null = use CLOUD_COMPLEX_MODEL
    LOCAL_OCR_MODEL: process.env.LOCAL_OCR_MODEL || null, // null = use LOCAL_COMPLEX_MODEL
    PROCESSING_MODE: (process.env.PROCESSING_MODE as "cloud" | "local") || "cloud",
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
    BASE_USE_REASONING: true,
    COMPLEX_USE_REASONING: true,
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
    tree_timeout: parseInt(process.env.TREE_TIMEOUT || "10"),
    client_timeout: parseInt(process.env.CLIENT_TIMEOUT || "3"),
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
