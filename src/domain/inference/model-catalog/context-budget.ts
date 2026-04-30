/**
 * Context windows and output-token budgets. Everything is derived from the
 * catalog entry of the model, so an unknown (cloud) model keeps the full budget.
 */

import { resolveSwapModel } from "./aliases";
import { LOCAL_MODEL_DISPLAY_NAMES } from "./display-names";
import { MODEL_SWAP_CATALOG } from "./swap-catalog";

/**
 * Returns the human-readable label for a given GGUF filename.
 * Looks up MODEL_SWAP_CATALOG by exact GGUF match — correctly shows which
 * model is actually loaded, not just the first alias registered on the port.
 * Falls back to alias-based LOCAL_MODEL_DISPLAY_NAMES, then the raw filename.
 */
export function getDisplayNameForGguf(gguf: string, fallbackAlias?: string): string {
  for (const spec of Object.values(MODEL_SWAP_CATALOG)) {
    if (spec.gguf === gguf) return spec.label;
  }
  if (fallbackAlias) return LOCAL_MODEL_DISPLAY_NAMES[fallbackAlias] ?? fallbackAlias;
  return gguf;
}

/**
 * Returns the context window size for a given model alias/key.
 * Checks MODEL_SWAP_CATALOG via resolveSwapModel; returns undefined for
 * unrecognized (cloud) models — caller should use a sensible default.
 */
export function getModelContextSize(model: string): number | undefined {
  const spec = resolveSwapModel(model);
  return spec?.ctxSize;
}

/**
 * Returns the model architecture's maximum supported context window.
 * Used by the UI to set the upper bound of the context slider.
 * Returns undefined for unrecognized (cloud) models.
 */
export function getModelMaxContext(model: string): number | undefined {
  const spec = resolveSwapModel(model);
  return spec?.modelMaxCtx;
}

/**
 * Returns a safe max_tokens value for a given model, scaled to its context window.
 *
 * For local models: returns min(ctxSize * fraction, budget).
 * For cloud models (not in catalog): returns the budget directly.
 *
 * @param model   Model alias or catalog key (e.g. "gemini-2.5-pro", "flash-0.8b")
 * @param task    "chat" (25% of context) | "ingestion" (50% of context)
 * @param budget  Hard cap — never exceed this value (default: 4096 for chat, 16384 for ingestion)
 */
export function getMaxOutputTokens(
  model: string,
  task: "chat" | "ingestion" = "chat",
  budget?: number,
  /** Approximate raw byte size of the input — enables size-aware token budget scaling for ingestion. */
  inputByteHint?: number,
): number {
  // ── Size-aware ingestion budget: scale output tokens to input size ────────
  // Prevents vision models from spending 3+ minutes exhausting 16K token budgets
  // on tiny files that need <2K tokens of JSON output.
  let effectiveBudget = budget;
  if (task === "ingestion" && inputByteHint !== undefined) {
    if (inputByteHint < 5_120) {
      // < 5 KB → 4K. A single dense page (price list, KPI table) can need more
      // JSON than the page size suggests: at 2K the Piani/listino PDF was cut
      // mid-array and every record was lost (finish_reason=length).
      effectiveBudget = Math.min(budget ?? 16384, 4096); // < 5 KB    → 4K
    } else if (inputByteHint < 20_480) {
      // 5–20 KB (e.g. a 13 KB staff-profile .txt):
      //   Brain (9B) at ~80 t/s: 6144 tokens ≈ 77s max wait.
      //   Conversation mode uses Brain — cap tighter to avoid 2-minute waits.
      //   Rich JSON for a 13 KB doc rarely exceeds 4K tokens; 6144 leaves headroom.
      //   If thinking leaks through (old llama-server), finish_reason=length is logged.
      //   Reverted from 12288 → 6144 per plan_majorIssues.md Issue 8.
      effectiveBudget = Math.min(budget ?? 16384, 6144); // 5–20 KB   → 6K
    } else if (inputByteHint < 102_400) {
      // 20–100 KB: raised from 12288 → 16384 (use the full default budget).
      effectiveBudget = Math.min(budget ?? 16384, 16384); // 20–100 KB → 16K
    }
    // > 100 KB: keep the full budget (default path below)
  }

  const defaultBudget = task === "chat" ? 4096 : 16384;
  const cap = effectiveBudget ?? defaultBudget;
  const ctxSize = getModelContextSize(model);
  if (ctxSize === undefined) {
    // Cloud model or unrecognized — use the full budget
    return cap;
  }
  // Reserve a fraction of the context for output:
  //   chat: 25% (leave 75% for system + history + retrieved records)
  //   ingestion: 50% (extraction output can be large)
  const fraction = task === "chat" ? 0.25 : 0.5;
  return Math.min(Math.floor(ctxSize * fraction), cap);
}
