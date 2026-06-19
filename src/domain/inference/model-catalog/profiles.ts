/**
 * Provider profiles — how a family of model ids maps to the speed/accuracy
 * hints the picker shows.
 */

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
