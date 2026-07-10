/**
 * Alias resolution for the swap catalog: legacy remap, then catalog key, then
 * exact alias, then the default entry of the routing port.
 */

import { LOCAL_ROUTER_PORTS } from "./local-endpoint";
import { MODEL_SWAP_CATALOG } from "./swap-catalog";
import type { SlotModelSpec } from "./swap-catalog";

/**
 * Legacy alias remapping — translates old/deprecated aliases to current catalog keys.
 * Applied in resolveSwapModel() before any other resolution step.
 */
export const LEGACY_ALIAS_REMAP: Record<string, string> = {
  "gemini-1.5-pro": "ds-r1-14b",
  "gemini-vl-32b": "big-brain",
  "gemini-big-brain": "big-brain",
};

/**
 * Resolves a model alias or catalog key to its SlotModelSpec.
 *
 * Resolution order:
 *  1. Direct catalog key match  ("vl-8b-think", "brain", "flash-2b")
 *  2. Exact alias match         ("gemini-1.5-pro-vision", "deepseek-r1-8b")
 *  3. Port-based fallback       — for Gemini routing aliases that exist in
 *     LOCAL_ROUTER_PORTS but have no dedicated catalog entry
 *     (e.g. "gemini-2.5-pro-preview", "gemini-2.5-flash", "gemini-1.5-pro-latest").
 *     Returns the ★ DEFAULT model for the target port so the correct GGUF is loaded.
 *
 * NOTE: The old partial-match ("substring contains") was intentionally removed.
 *   It caused false positives: "gemini-2.5-flash-lite".includes("gemini-2.5-flash") = true
 *   would resolve "gemini-2.5-flash" to the 0.8B model instead of the 4B default.
 */
export function resolveSwapModel(modelKey: string): SlotModelSpec | null {
  // 0. Legacy alias remap — translate deprecated aliases to current catalog keys
  const remapped = LEGACY_ALIAS_REMAP[modelKey];
  if (remapped) modelKey = remapped;

  // 1. Direct catalog key match
  const spec = MODEL_SWAP_CATALOG[modelKey];
  if (spec) return spec;

  // 2. Exact alias match
  for (const spec of Object.values(MODEL_SWAP_CATALOG)) {
    if (spec.alias === modelKey) return spec;
  }

  // 3. Port-based fallback — for recognized routing aliases with no catalog entry.
  //    Looks up the port from LOCAL_ROUTER_PORTS, then finds the ★ DEFAULT entry
  //    for that port so the correct GGUF filename is returned.
  const targetPort = LOCAL_ROUTER_PORTS[modelKey];
  if (targetPort !== undefined) {
    const candidates = Object.values(MODEL_SWAP_CATALOG).filter((s) => s.port === targetPort);
    // Prefer the slot's ★ DEFAULT entry; fall back to the first candidate for the port.
    return candidates.find((s) => s.label.includes("★")) ?? candidates[0] ?? null;
  }

  return null;
}
