/**
 * The GET /user/config/models payload: providers → models → picker metadata.
 */

import { LOCAL_MODEL_DISPLAY_NAMES, MODEL_DISPLAY_NAMES } from "./display-names";
import { inferAccuracy, inferSpeed } from "./profiles";
import { providerToApiKeys, providerToModels } from "./provider-maps";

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
