/**
 * Applying a model configuration to the GPU stack.
 *
 * `applyModelConfig` was a 185-line function in `routes/api.ts` that read three
 * module-level variables, spawned processes inline and wrote env.local — the
 * route that called it did nothing but forward the body. It lives here now,
 * taking the runtime state it acts on, and the only thing it inherits from the
 * route layer is the request that triggered it.
 *
 * The order of preference is the deployment's: the router's control plane if
 * configured, then SSH or the local swap script, then "record it and let the
 * next restart pick it up". Every branch updates the runtime state, because
 * "which GGUF is loaded" is the answer that decides whether the *next* save
 * needs to swap anything.
 */
import { logInfo, logWarn, logError } from "../../../shared/pipeline-logger";
import { MODEL_SWAP_CATALOG, resolveSwapModel } from "../../../domain/inference/model-registry";
import {
  callRouterControl,
  spawnSlotSwap,
  stackControlConfig,
  writeEnvLocal,
} from "./process-supervisor";
import type { SlotSwapResult } from "@enviria/contracts";
import type { RuntimeState, SlotKey } from "./runtime-state";

/** Slot → physical port. Fixed: the slot decides the port, not the catalog. */
const SLOT_PORT: Record<SlotKey, number> = { flash: 8082, brain: 8081, ocr: 8083 };

/** What one slot did when asked to swap. */
/** The swap report is the contract's: the client decodes the same shape. */
export type { SlotSwapResult } from "@enviria/contracts";

export interface ApplyModelConfigOptions {
  /** Gemini alias or catalog key, e.g. "gemini-1.5-flash-8b". */
  flash?: string;
  brain?: string;
  ocr?: string;
  /** Per-slot inference overrides — applied even when only temp/ctx changed. */
  flashTemp?: number;
  brainTemp?: number;
  ocrTemp?: number;
  flashCtx?: number;
  brainCtx?: number;
  ocrCtx?: number;
}

/** Every alias registered for a slot, so the server accepts them all after a swap. */
function allAliasesForSlot(slot: SlotKey): string {
  return Object.values(MODEL_SWAP_CATALOG)
    .filter((s) => s.slot === slot)
    .map((s) => s.alias)
    .join(" ");
}

/**
 * Resolve aliases → GGUFs, skip unchanged slots, swap only what changed, and
 * persist the result to env.local.
 *
 * Fire-and-forget safe: spawned children are detached and unref'd, so the
 * response returns while the model loads.
 */
export async function applyModelConfig(
  runtime: RuntimeState,
  opts: ApplyModelConfigOptions,
): Promise<SlotSwapResult[]> {
  const results: SlotSwapResult[] = [];
  const { swapScript, sshSwapCmd, routerControlUrl } = stackControlConfig();

  const slotsToCheck: Array<{ key: SlotKey; alias?: string; temp?: number; ctx?: number }> = [
    { key: "flash", alias: opts.flash, temp: opts.flashTemp, ctx: opts.flashCtx },
    { key: "brain", alias: opts.brain, temp: opts.brainTemp, ctx: opts.brainCtx },
    { key: "ocr", alias: opts.ocr, temp: opts.ocrTemp, ctx: opts.ocrCtx },
  ];

  const envUpdates: Record<string, string> = {};

  for (const { key, alias, temp, ctx } of slotsToCheck) {
    if (!alias && temp === undefined && ctx === undefined) continue;

    // Resolve GGUF from alias — with no alias, keep whatever the slot holds.
    const spec = alias ? resolveSwapModel(alias) : null;
    if (alias && !spec) {
      results.push({ slot: key, spawned: false, message: `Unknown model "${alias}" — skipped` });
      continue;
    }

    // big_brain absorbs flash: the mode runs one 32B model, so there is no flash
    // slot to swap and no point restarting it.
    if (runtime.stackMode === "big_brain" && key === "flash") {
      results.push({
        slot: key,
        spawned: false,
        message: "Brain mode active — flash slot not loaded, swap skipped",
      });
      continue;
    }

    const targetGguf = spec?.gguf ?? runtime.slotModel(key);
    const targetMmproj = spec?.mmproj ?? null;

    const ggufChanged = runtime.slotModel(key) !== targetGguf;
    const paramChanged = temp !== undefined || ctx !== undefined;
    if (!ggufChanged && !paramChanged) {
      results.push({
        slot: key,
        spawned: false,
        message: `Slot ${key} already running ${targetGguf} with same params — skipped`,
      });
      continue;
    }

    // The slot's own port — not the catalog entry's — so any GGUF can be
    // assigned to any slot (a 2B model can be the "brain").
    const targetPort = SLOT_PORT[key];
    const slotAliases = allAliasesForSlot(key);

    const effectiveCtx = ctx ?? spec?.ctxSize ?? 32768;
    const effectiveBatch = spec?.batchSize ?? 512;
    const tempFlag = temp !== undefined ? ` --temp ${temp}` : "";
    const effectiveFlags = `${spec?.extraFlags ?? ""}${tempFlag}`.trim();

    const envKey = key === "flash" ? "FLASH_MODEL" : key === "brain" ? "BRAIN_MODEL" : "OCR_MODEL";
    const label = spec?.label ?? targetGguf;

    // In big_brain mode the brain slot *is* the big brain — persist both names.
    const extraEnvKeys: Record<string, string> = {};
    if (runtime.stackMode === "big_brain" && key === "brain") {
      extraEnvKeys["BIG_BRAIN_MODEL"] = targetGguf;
      if (targetMmproj) extraEnvKeys["BIG_BRAIN_MMPROJ"] = targetMmproj;
    }

    const recordSwap = (): void => {
      runtime.setSlotModel(key, targetGguf);
      envUpdates[envKey] = targetGguf;
      Object.assign(envUpdates, extraEnvKeys);
      if (targetMmproj) envUpdates["OCR_MMPROJ"] = targetMmproj;
    };

    // ── Priority 1: router control API — same-machine or Docker deploy ──────
    if (routerControlUrl) {
      const ctrlBody = await callRouterControl(routerControlUrl, "/control/swap-slot", {
        port: targetPort,
        model: targetGguf,
        mmproj: targetMmproj ?? "",
        aliases: slotAliases,
        ctx: effectiveCtx,
        batch: effectiveBatch,
        extra_flags: effectiveFlags,
      });
      if (ctrlBody) {
        recordSwap();
        logInfo(`🔄  applyModelConfig (router ctrl): ${key}→:${targetPort}  ${label}`);
        results.push({
          slot: key,
          spawned: Boolean(ctrlBody.spawned),
          message: String(ctrlBody.message ?? `Swapping ${key} → ${label} via router control`),
        });
        continue;
      }
    }

    // ── No swap script: record it, let the next restart apply it ───────────
    if (!swapScript && !sshSwapCmd) {
      recordSwap();
      results.push({
        slot: key,
        spawned: false,
        message:
          "SWAP_SCRIPT not configured — env.local updated; changes take effect on next stack restart",
      });
      continue;
    }

    // ── Priority 2/3: SSH or local spawn ───────────────────────────────────
    try {
      const outcome = spawnSlotSwap({
        port: targetPort,
        gguf: targetGguf,
        mmproj: targetMmproj ?? "",
        aliases: slotAliases,
        ctx: effectiveCtx,
        batch: effectiveBatch,
        extraFlags: effectiveFlags,
      });
      recordSwap();
      logInfo(
        `🔄  applyModelConfig: ${key}→:${targetPort}  ${label}  ctx=${effectiveCtx}  temp=${temp ?? "default"}  pid=${outcome.pid}`,
      );
      results.push({
        slot: key,
        spawned: true,
        message: `Swapping ${key} → ${label} (port ${targetPort}). Poll /api/custom/model-status for readiness.`,
      });
    } catch (err) {
      logError(`❌  applyModelConfig spawn failed for ${key}:`, err);
      results.push({ slot: key, spawned: false, message: `Spawn failed: ${String(err)}` });
    }
  }

  // Persist every changed model variable in one write.
  if (Object.keys(envUpdates).length > 0) {
    writeEnvLocal(envUpdates).catch((e) =>
      logWarn("⚠️  writeEnvLocal failed (non-fatal):", String(e)),
    );
  }

  return results;
}
