/**
 * ResourcePlanner — VRAM budget planner for the local AI stack.
 *
 * Given a set of slot model choices, GPU VRAM, and safety margin,
 * determines whether the stack fits and provides ordered remediations if not.
 *
 * Used by:
 *   - POST /api/custom/plan-stack  (pure computation endpoint)
 *   - applyModelConfig()           (pre-flight check before spawning)
 *   - ModelMemoryBar.tsx           (UI live preview via plan-stack API)
 */

import { resolveSwapModel, type SlotModelSpec, type SlotType } from "./model-registry";

// ── Types ────────────────────────────────────────────────────────────────────

export interface SlotInput {
  /** Model alias or catalog key (e.g. "gemini-1.5-flash", "brain", "vl-8b-think") */
  model: string;
  /** Requested context window (tokens). Falls back to spec.ctxSize if omitted. */
  ctx?: number;
}

export interface SlotResult {
  slot: SlotType;
  model: string;
  label: string;
  weightGb: number;
  kvGb: number;
  totalGb: number;
  ctx: number;
  runtime: string;
  defaultTemp: number;
}

export interface Remediation {
  /** What to do: "reduce_ctx" | "unload_slot" */
  action: "reduce_ctx" | "unload_slot";
  /** Which slot to act on */
  slot: SlotType;
  /** For reduce_ctx: the new recommended context size */
  newCtx?: number;
  /** How much VRAM (GB) this remediation frees */
  savingsGb: number;
  /** Human-readable message (verbose) */
  message: string;
  /** Concise UI label — e.g. "Brain ctx 128K → 64K  saves 0.9 GB" */
  shortLabel: string;
}

export interface PlanResult {
  fits: boolean;
  gpuGb: number;
  safetyPct: number;
  budgetGb: number;
  usedGb: number;
  kvGb: number;
  totalGb: number;
  freeGb: number;
  perSlot: SlotResult[];
  remediations: Remediation[];
}

// ── Constants ────────────────────────────────────────────────────────────────

export const DEFAULT_SAFETY_MARGIN_PCT = 15;

/** Context reduction ladder — try each step until the stack fits */
const CTX_LADDER = [131072, 65536, 32768, 16384, 8192, 4096] as const;
const MIN_CTX_K = 4; // 4096 = absolute minimum usable context

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Parse VRAM string like "~5.5 GB" or "~0.7 GB" into a number. */
export function parseVramGb(vram: string): number {
  const match = vram.replace(/[^\d.]/g, "");
  const val = parseFloat(match);
  return isFinite(val) ? val : 0;
}

/** Format token count as "128K" or "8K" */
function fmtK(tokens: number): string {
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

/** Compute KV cache cost in GB for a given model and context window. */
function computeKvGb(spec: SlotModelSpec, ctx: number): number {
  // kvGbPerKToken = GB per 1000 tokens
  return spec.kvGbPerKToken * (ctx / 1000);
}

// ── Main planner ─────────────────────────────────────────────────────────────

export function plan(opts: {
  flash?: SlotInput;
  brain?: SlotInput;
  ocr?: SlotInput;
  gpuGb: number;
  safetyPct?: number;
}): PlanResult {
  const { gpuGb, safetyPct = DEFAULT_SAFETY_MARGIN_PCT } = opts;
  const budgetGb = gpuGb * (1 - safetyPct / 100);

  const perSlot: SlotResult[] = [];
  const slotInputs: Array<{ slotType: SlotType; input: SlotInput }> = [];

  if (opts.flash?.model) slotInputs.push({ slotType: "flash", input: opts.flash });
  if (opts.brain?.model) slotInputs.push({ slotType: "brain", input: opts.brain });
  if (opts.ocr?.model)   slotInputs.push({ slotType: "ocr",   input: opts.ocr });

  for (const { slotType, input } of slotInputs) {
    const spec = resolveSwapModel(input.model);
    if (!spec) continue;

    const ctx = input.ctx ?? spec.ctxSize;
    const weightGb = parseVramGb(spec.vram);
    const kvGb = computeKvGb(spec, ctx);

    perSlot.push({
      slot: slotType,
      model: input.model,
      label: spec.label,
      weightGb,
      kvGb,
      totalGb: weightGb + kvGb,
      ctx,
      runtime: spec.runtime,
      defaultTemp: spec.genParams.temperature,
    });
  }

  const usedGb = perSlot.reduce((s, p) => s + p.weightGb, 0);
  const kvGb = perSlot.reduce((s, p) => s + p.kvGb, 0);
  const totalGb = usedGb + kvGb;
  const freeGb = Math.max(0, budgetGb - totalGb);
  const fits = totalGb <= budgetGb;

  const remediations: Remediation[] = [];

  if (!fits) {
    // Strategy 1: Try reducing context on the biggest KV consumers first
    // Sort slots by KV cost descending
    const sortedByKv = [...perSlot].sort((a, b) => b.kvGb - a.kvGb);

    let simTotal = totalGb;

    for (const slotResult of sortedByKv) {
      if (simTotal <= budgetGb) break;

      const spec = resolveSwapModel(slotResult.model);
      if (!spec) continue;

      // Find the next smaller context in the ladder
      for (const step of CTX_LADDER) {
        if (step >= slotResult.ctx) continue;
        if (step < MIN_CTX_K * 1024) continue;

        const newKv = computeKvGb(spec, step);
          const savings = slotResult.kvGb - newKv;
          if (savings > 0.05) {
            remediations.push({
              action: "reduce_ctx",
              slot: slotResult.slot,
              newCtx: step,
              savingsGb: parseFloat(savings.toFixed(2)),
              message: `Reduce ${slotResult.slot} context from ${slotResult.ctx} → ${step} tokens (saves ~${savings.toFixed(1)} GB KV)`,
              shortLabel: `${slotResult.slot.charAt(0).toUpperCase() + slotResult.slot.slice(1)} ctx ${fmtK(slotResult.ctx)} → ${fmtK(step)}  saves ${savings.toFixed(1)} GB`,
            });
          simTotal -= savings;
          // Update simulated KV for further checks
          slotResult.kvGb = newKv;
          slotResult.totalGb = slotResult.weightGb + newKv;
          break; // Only one ctx reduction per slot
        }
      }
    }

    // Strategy 2: If still over budget, suggest unloading slots (smallest weight first to preserve the most useful slot)
    if (simTotal > budgetGb) {
      const sortedByWeight = [...perSlot].sort((a, b) => a.weightGb - b.weightGb);
      for (const slotResult of sortedByWeight) {
        if (simTotal <= budgetGb) break;

        const savings = slotResult.weightGb + slotResult.kvGb;
        remediations.push({
          action: "unload_slot",
          slot: slotResult.slot,
          savingsGb: parseFloat(savings.toFixed(2)),
          message: `Unload ${slotResult.slot} slot (${slotResult.label}) — frees ~${savings.toFixed(1)} GB`,
          shortLabel: `Unload ${slotResult.slot.charAt(0).toUpperCase() + slotResult.slot.slice(1)} slot  saves ${savings.toFixed(1)} GB`,
        });
        simTotal -= savings;
      }
    }
  }

  return {
    fits,
    gpuGb,
    safetyPct,
    budgetGb: parseFloat(budgetGb.toFixed(2)),
    usedGb: parseFloat(usedGb.toFixed(2)),
    kvGb: parseFloat(kvGb.toFixed(2)),
    totalGb: parseFloat(totalGb.toFixed(2)),
    freeGb: parseFloat(freeGb.toFixed(2)),
    perSlot,
    remediations,
  };
}

// ── NGL (GPU Layer Offload) Computation ──────────────────────────────────────
//
// When total VRAM demand exceeds the GPU hard cap, the OCR slot is the
// sacrificial lamb — Flash and Brain always get full GPU priority (-ngl 999).
// The OCR slot receives a computed -ngl so the remaining VRAM is fully used.
//
// Formula:  ngl = floor( (availableVramGb / modelWeightGb) × numLayers )
// numLayers must come from SlotModelSpec.numLayers (architecture-specific).
// transformers models (runtime === "transformers") never use -ngl → 0.
//
// GPU hard cap: gpuGb - 0.5 by default (leaves ~0.5 GB for CUDA context + OS).
// Override via planWithNgl({ gpuHardCapGb: 23.5 }).
//
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A model was partially spilled from VRAM to DDR5 system RAM.
 * Returned by planWithNgl() when the OCR slot cannot fully fit on the GPU.
 * Consumed by the frontend to show a degraded-performance warning banner.
 */
export interface SpillWarning {
  /** Always "degraded" — signals the frontend to render a warning banner. */
  status: "degraded";
  /** Which slot was spilled (always "ocr" in current priority scheme). */
  slot: SlotType;
  /** Model alias (e.g. "gemini-1.5-pro-vision"). */
  alias: string;
  /** Human-readable label from MODEL_SWAP_CATALOG. */
  label: string;
  /** The -ngl value that was computed and will be passed to llama-server. */
  ngl: number;
  /** Total transformer layers in this model (architecture constant). */
  totalLayers: number;
  /** Layers placed on GPU VRAM. */
  gpuLayers: number;
  /** Layers placed on DDR5 system RAM. */
  cpuLayers: number;
  /** Percentage of layers on GPU (0–100). */
  gpuFractionPct: number;
  /**
   * Ready-to-display warning string for the frontend.
   * Example: "VRAM limit exceeded (24 GB). OCR model partially offloaded to
   *           DDR5 RAM (62% on GPU, 38% on CPU). Ingestion will be ~27% slower."
   */
  warning: string;
}

/** Per-slot NGL allocation produced by planWithNgl(). */
export interface NglAllocation {
  slot: SlotType;
  /** The -ngl value to pass to llama-server. 999 = fully offloaded. 0 = all CPU. */
  ngl: number;
  /** True when the entire model fits in VRAM (ngl >= numLayers). */
  fullyOffloaded: boolean;
}

/**
 * Full plan result with per-slot NGL values and optional spill warning.
 * Extends PlanResult — safe to use wherever PlanResult is accepted.
 */
export interface PlanWithNglResult extends PlanResult {
  /** GPU hard ceiling used for NGL computation (gpuGb - 0.5 by default). */
  hardCapGb: number;
  /** One entry per loaded slot. Used by the backend to set -ngl on each launch/swap. */
  nglPerSlot: NglAllocation[];
  /**
   * Present when the OCR slot had to be partially spilled to system RAM.
   * Pass this directly to the frontend for the degraded-mode banner.
   */
  spill?: SpillWarning;
}

/**
 * Compute the optimal -ngl value for a model given available VRAM.
 *
 * @param weightGb       Total model weight in GB (from parseVramGb(spec.vram))
 * @param numLayers      Transformer layer count (from spec.numLayers). 0 = transformers/N/A.
 * @param availableVramGb  VRAM budget for this slot in GB
 * @returns  -ngl value: 999 = all on GPU, 0 = all on CPU, intermediate = partial spill
 */
export function computeNgl(
  weightGb: number,
  numLayers: number,
  availableVramGb: number,
): number {
  if (numLayers === 0) return 0;                     // transformers — no -ngl
  if (availableVramGb <= 0) return 0;                // no VRAM budget at all
  if (availableVramGb >= weightGb) return 999;       // full offload — all layers fit
  const fraction = Math.min(1, availableVramGb / weightGb);
  return Math.max(1, Math.floor(fraction * numLayers));
}

/**
 * Full stack plan with per-slot -ngl computation and frontend spill warning.
 *
 * Priority order (Flash/Brain always win, OCR is sacrificial):
 *   1. Flash → -ngl 999 (always fully offloaded)
 *   2. Brain → -ngl 999 (always fully offloaded)
 *   3. OCR   → -ngl computed from remaining VRAM after Flash + Brain
 *
 * The returned `spill` object is ready to be sent to the frontend as-is.
 * The returned `nglPerSlot` entries provide the exact -ngl flag for each
 * llama-server launch / swap_slot.sh invocation.
 *
 * @param opts.gpuHardCapGb  Hard GPU ceiling for NGL math (default: gpuGb − 0.5).
 *                           Use 23.5 for a 24 GB RTX 3090 Ti (leaves CUDA ctx overhead).
 */
export function planWithNgl(opts: {
  flash?: SlotInput;
  brain?: SlotInput;
  ocr?: SlotInput;
  gpuGb: number;
  safetyPct?: number;
  /** GPU hard ceiling for NGL math. Defaults to gpuGb − 0.5 (CUDA context overhead). */
  gpuHardCapGb?: number;
}): PlanWithNglResult {
  // Run the standard budget plan (ctx + weight fits / remediations)
  const basePlan = plan(opts);

  const hardCapGb = opts.gpuHardCapGb ?? Math.max(0, opts.gpuGb - 0.5);

  // Resolve specs for each slot
  const flashSpec = opts.flash?.model ? resolveSwapModel(opts.flash.model) : null;
  const brainSpec = opts.brain?.model ? resolveSwapModel(opts.brain.model) : null;
  const ocrSpec   = opts.ocr?.model   ? resolveSwapModel(opts.ocr.model)   : null;

  const flashGb = flashSpec ? parseVramGb(flashSpec.vram) : 0;
  const brainGb = brainSpec ? parseVramGb(brainSpec.vram) : 0;
  const ocrGb   = ocrSpec   ? parseVramGb(ocrSpec.vram)   : 0;

  // Flash + Brain claim their full VRAM first
  const priorityUsedGb  = flashGb + brainGb;
  const availableForOcr = Math.max(0, hardCapGb - priorityUsedGb);

  const nglPerSlot: NglAllocation[] = [];

  if (flashSpec) {
    nglPerSlot.push({ slot: "flash", ngl: 999, fullyOffloaded: true });
  }

  if (brainSpec) {
    nglPerSlot.push({ slot: "brain", ngl: 999, fullyOffloaded: true });
  }

  let spill: SpillWarning | undefined;

  if (ocrSpec) {
    const numLayers = ocrSpec.numLayers;
    const ngl = computeNgl(ocrGb, numLayers, availableForOcr);
    const fullyOffloaded = ngl >= numLayers && numLayers > 0;

    nglPerSlot.push({ slot: "ocr", ngl, fullyOffloaded });

    // Build a spill warning when OCR is partially or fully on CPU
    if (!fullyOffloaded && ocrSpec.runtime !== "transformers" && numLayers > 0) {
      const gpuLayers      = Math.min(ngl, numLayers);
      const cpuLayers      = numLayers - gpuLayers;
      const gpuFractionPct = Math.round((gpuLayers / numLayers) * 100);
      // Rough degradation estimate: CPU-side matrix ops are ~8–10× slower.
      // Each 1% of layers moved to CPU ≈ ~0.7% slower (linear approximation).
      const degradationPct = Math.round((100 - gpuFractionPct) * 0.7);

      spill = {
        status: "degraded",
        slot: "ocr",
        alias: ocrSpec.alias,
        label: ocrSpec.label,
        ngl,
        totalLayers: numLayers,
        gpuLayers,
        cpuLayers,
        gpuFractionPct,
        warning:
          `VRAM limit exceeded (${opts.gpuGb} GB). OCR model partially offloaded to ` +
          `DDR5 RAM (${gpuFractionPct}% on GPU, ${100 - gpuFractionPct}% on CPU). ` +
          `Ingestion will be ~${degradationPct}% slower.`,
      };
    }

    // Edge case: OCR slot gets zero layers → it won't function at all
    if (ngl === 0 && ocrSpec.runtime !== "transformers") {
      const savings = ocrGb;
      spill = {
        status: "degraded",
        slot: "ocr",
        alias: ocrSpec.alias,
        label: ocrSpec.label,
        ngl: 0,
        totalLayers: numLayers,
        gpuLayers: 0,
        cpuLayers: numLayers,
        gpuFractionPct: 0,
        warning:
          `VRAM limit exceeded (${opts.gpuGb} GB). Insufficient VRAM for OCR slot ` +
          `(needs ${ocrGb.toFixed(1)} GB, available ${availableForOcr.toFixed(1)} GB after Flash+Brain). ` +
          `Unloading OCR slot is recommended (saves ~${savings.toFixed(1)} GB).`,
      };
    }
  }

  return {
    ...basePlan,
    hardCapGb: parseFloat(hardCapGb.toFixed(2)),
    nglPerSlot,
    spill,
  };
}
