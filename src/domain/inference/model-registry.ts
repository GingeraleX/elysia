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
 *
 * The implementation lives in ./model-catalog/*; this module is the stable
 * import point for routes, services and tests.
 */

export {
  PROCESSING_MODES,
  isProcessingMode,
  LOCAL_CONFIG,
  ONLINE_CONFIG,
  getDefaultConfigForMode,
} from "./model-catalog/modes";
export type { ProcessingMode } from "./model-catalog/modes";

export {
  apiKeyToProvider,
  providerToModels,
  providerToApiKeys,
  getAvailableModels,
  getAvailableProviders,
} from "./model-catalog/provider-maps";

export {
  LOCAL_ROUTER_BASE_URL,
  LOCAL_FLASH_URL,
  LOCAL_BRAIN_URL,
  LOCAL_VISION_URL,
  PROVIDER_URLS,
  canonicalProvider,
  resolveProviderApiKey,
  resolveLocalModel,
  resolveCloudModel,
  resolveModelEndpoint,
} from "./model-catalog/endpoints";
export type { ModelEndpoint } from "./model-catalog/endpoints";

export {
  LOCAL_ROUTER_PORTS,
  LOCAL_SLOTS,
  LOCAL_SLOT_NAMES,
  LOCAL_SLOT_HEALTH_KEYS,
  healthUrl,
  normaliseLocalBase,
  resolveLocalEndpoint,
} from "./model-catalog/local-endpoint";
export type { EndpointSource, LocalEndpoint, LocalSlot } from "./model-catalog/local-endpoint";

export {
  CLOUD_EMBED_MODELS,
  LOCAL_EMBED_MODELS,
  resolveEmbedModel,
  resolveOcrModel,
} from "./model-catalog/embeddings";

export { resolveRerankModel, resolveCloudRerankEndpoint } from "./model-catalog/reranking";

export { MODEL_DISPLAY_NAMES, LOCAL_MODEL_DISPLAY_NAMES } from "./model-catalog/display-names";

export { registerProviderProfile, inferSpeed, inferAccuracy } from "./model-catalog/profiles";
export type { ProviderProfile } from "./model-catalog/profiles";

export { buildModelsResponse } from "./model-catalog/models-response";

export { MODEL_SWAP_CATALOG, getSlotCatalog } from "./model-catalog/swap-catalog";
export type { SlotType, ModelRuntime, SlotModelSpec } from "./model-catalog/swap-catalog";

export { LEGACY_ALIAS_REMAP, resolveSwapModel } from "./model-catalog/aliases";

export {
  getDisplayNameForGguf,
  getModelContextSize,
  getModelMaxContext,
  getMaxOutputTokens,
} from "./model-catalog/context-budget";

export { isGemma4Alias, needsThinkingDisable } from "./model-catalog/thinking";
