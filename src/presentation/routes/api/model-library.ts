/**
 * The model library: what a slot can run, and moving the slots onto it.
 *
 * Slot status, the downloadable catalog, hot-swap and the stack plan. Split out
 * of `routes/api.ts` as its own registry group, so the parity suite mounts it
 * alone and compares it to its declared paths.
 */

import { t } from "elysia";
import type { DecoratedApp } from "../../../app/base";
import { STATUS_BY_CODE } from "../../http/errors";
import {
  LOCAL_ROUTER_PORTS,
  MODEL_SWAP_CATALOG,
  ONLINE_CONFIG,
  getDisplayNameForGguf,
  getSlotCatalog,
  resolveSwapModel,
} from "../../../domain/inference/model-registry";
import { logInfo } from "../../../shared/pipeline-logger";
import { plan as planStack } from "../../../application/planning/resource-planner";
import type { SlotType } from "../../../domain/inference/model-registry";
import type {
  RuntimeState,
  SlotKey,
} from "../../../infrastructure/inference/runtime/runtime-state";
import { spawnSlotSwap } from "../../../infrastructure/inference/runtime/process-supervisor";
import { applyModelConfig } from "../../../infrastructure/inference/runtime/model-runtime";

const SWAP_SLOT_BODY = t.Object({
  model: t.Optional(t.String()),
  ctx_size: t.Optional(t.Number()),
});

/**
 * `/api/custom/plan-stack` needs a GPU size to plan against; every slot is
 * optional because the caller may plan for a stack it has not configured yet.
 */
const PLAN_STACK_BODY = t.Object({
  flash: t.Optional(t.String()),
  brain: t.Optional(t.String()),
  ocr: t.Optional(t.String()),
  flash_ctx: t.Optional(t.Number()),
  brain_ctx: t.Optional(t.Number()),
  ocr_ctx: t.Optional(t.Number()),
  gpu_gb: t.Number(),
  safety_pct: t.Optional(t.Number()),
  stack_mode: t.Optional(t.String()),
});

const APPLY_MODEL_CONFIG_BODY = t.Object({
  flash: t.Optional(t.String()),
  brain: t.Optional(t.String()),
  ocr: t.Optional(t.String()),
  flash_temperature: t.Optional(t.Number()),
  brain_temperature: t.Optional(t.Number()),
  ocr_temperature: t.Optional(t.Number()),
  flash_ctx: t.Optional(t.Number()),
  brain_ctx: t.Optional(t.Number()),
  ocr_ctx: t.Optional(t.Number()),
});

export const createApiModelRoutes = (app: DecoratedApp, runtime: RuntimeState) => {
  // GET /api/custom/model-status
  // Probes local inference via temp_router /v1/models (works over SSH tunnel).
  // Cloud mode: returns configured model names immediately (always "ready").
  const modelStatus = app.get("/api/custom/model-status", async () => {
    const agentsScript = process.env.AGENTS_SCRIPT;
    const sshAgentsCmd = process.env.SSH_AGENTS_CMD;
    const swapScript = process.env.SWAP_SCRIPT;
    const sshSwapCmd = process.env.SSH_SWAP_CMD;
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");
    const scriptsConfigured = !!(agentsScript || sshAgentsCmd || agentsRouterCtrl);
    const swapConfigured = !!(swapScript || sshSwapCmd || agentsRouterCtrl);

    if (runtime.processingMode === "cloud") {
      return {
        mode: "cloud",
        ready: true,
        scripts_configured: scriptsConfigured,
        swap_configured: swapConfigured,
        slots: {
          base: {
            ready: true,
            model: process.env.CLOUD_BASE_MODEL ?? ONLINE_CONFIG.BASE_MODEL,
            provider: ONLINE_CONFIG.BASE_PROVIDER,
          },
          complex: {
            ready: true,
            model: process.env.CLOUD_COMPLEX_MODEL ?? ONLINE_CONFIG.COMPLEX_MODEL,
            provider: ONLINE_CONFIG.COMPLEX_PROVIDER,
          },
          embedding: {
            ready: true,
            model: process.env.CLOUD_EMBED_MODEL ?? "gemini-embedding-001",
            provider: "gemini",
          },
          extraction: {
            ready: true,
            model:
              process.env.CLOUD_OCR_MODEL ??
              process.env.CLOUD_COMPLEX_MODEL ??
              ONLINE_CONFIG.COMPLEX_MODEL,
            provider: ONLINE_CONFIG.COMPLEX_PROVIDER,
          },
        },
      };
    }

    // Local mode — probe via router /v1/models endpoint.
    // We intentionally use the router (8090) rather than individual slots (8081/8082/8083)
    // because only 8090 is forwarded when developing with an SSH tunnel.
    const localBase = (process.env.LOCAL_MODEL_API_BASE ?? "http://127.0.0.1:8090/v1")
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/, "");

    const loadedAliases: string[] = [];
    let routerReady = false;
    let routerError: string | null = null;
    try {
      const r = await fetch(`${localBase}/models`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        routerReady = true;
        const data = await r.json();
        for (const item of (data.data ?? data.models ?? []) as Array<{ id?: string } | string>) {
          const id = typeof item === "object" ? (item.id ?? "") : item;
          if (id) loadedAliases.push(id);
        }
      } else {
        routerError = `Router returned HTTP ${r.status}`;
      }
    } catch (e: unknown) {
      // Distinguish "connection refused" from other errors.
      // In Docker the route is host.docker.internal:8090 — no SSH tunnel needed.
      // In dev the route is 127.0.0.1:8090 — tunnel must be open.
      const msg = e instanceof Error ? e.message : String(e);
      const isDockerDeploy =
        !!agentsRouterCtrl ||
        (process.env.LOCAL_MODEL_API_BASE ?? "").includes("host.docker.internal");
      routerError =
        msg.includes("ECONNREFUSED") || msg.includes("connect")
          ? isDockerDeploy
            ? `Router unreachable — is start_agents.sh running on the host? (port 8090 not responding via host.docker.internal)`
            : `Router unreachable — is the SSH tunnel open? (ssh -N -L 8090:localhost:8090 c01-ts)`
          : `Router probe failed: ${msg}`;
    }

    const isBigBrain = runtime.stackMode === "big_brain";

    // ── Sync slotState with physical GPU state ───────────────────────────
    // If the router control API is configured and reachable, poll /control/slot-state
    // to get the real loaded models. This keeps slotState accurate even after manual
    // restarts or container restarts where models keep running on the host.
    if (agentsRouterCtrl && routerReady) {
      try {
        const stateRes = await fetch(`${agentsRouterCtrl}/control/slot-state`, {
          signal: AbortSignal.timeout(2000),
        });
        if (stateRes.ok) {
          const state = (await stateRes.json()) as Record<
            string,
            { ready: boolean; models: string[] }
          >;
          for (const [slotKey, info] of Object.entries(state)) {
            const [reportModel] = info.models;
            if (info.ready && reportModel !== undefined) {
              // The first model ID from llama-server /v1/models is the --alias value
              // which maps to a GGUF via MODEL_SWAP_CATALOG
              const spec = resolveSwapModel(reportModel);
              if (spec) {
                runtime.setSlotModel(slotKey as SlotKey, spec.gguf);
              }
            }
          }
        }
      } catch {
        // Non-fatal — slotState stays as-is
      }
    }

    // Slot-readiness: a slot is ready when ANY loaded alias maps to its port.
    // Using LOCAL_ROUTER_PORTS is the canonical check — it covers ALL model families
    // including Gemma 4 (e.g. "gemma-4-e2b-flash" → 8082, "gemma-4-e4b-brain" → 8081,
    // "gemma-4-e2b" → 8083) without relying on fragile alias-name pattern matching.
    const flashReady =
      routerReady &&
      loadedAliases.some((a) => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8082 && !a.includes("big"));
    const brainReady =
      routerReady &&
      loadedAliases.some((a) => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8081 || a.includes("big"));
    // In big_brain mode, OCR is not a separate slot — the brain model handles all modalities.
    // Probing port 8083 in big_brain mode would always return false (not running) and show
    // "Not running" in the UI, confusing users. Use brainReady instead.
    const ocrReady = isBigBrain
      ? brainReady
      : routerReady && loadedAliases.some((a) => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8083);

    // Resolve which alias is actually loaded on each slot using LOCAL_ROUTER_PORTS.
    // This ensures "model" in the response reflects the real GGUF, not a hardcoded default.
    const flashAlias = loadedAliases.find(
      (a) => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8082 && !a.includes("big"),
    );
    const brainAlias = loadedAliases.find(
      (a) => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8081 && !a.includes("big"),
    );
    const ocrAlias = loadedAliases.find((a) => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8083);

    const flashModelName = flashReady
      ? getDisplayNameForGguf(runtime.slotModel("flash"), flashAlias)
      : "Not running";
    const brainModelName = isBigBrain
      ? getDisplayNameForGguf(runtime.slotModel("brain"), brainAlias ?? "gemini-big-brain")
      : brainReady
        ? getDisplayNameForGguf(runtime.slotModel("brain"), brainAlias)
        : "Not running";
    const ocrModelName = ocrReady
      ? getDisplayNameForGguf(runtime.slotModel("ocr"), ocrAlias)
      : "Not running";

    return {
      mode: "local",
      stack_mode: runtime.stackMode,
      ready: routerReady && (isBigBrain ? brainReady : flashReady),
      // ── Control-plane status ────────────────────────────────────────────
      scripts_configured: scriptsConfigured,
      swap_configured: swapConfigured,
      router_control_configured: !!agentsRouterCtrl,
      router_url: localBase,
      router_reachable: routerReady,
      router_error: routerError ?? undefined,
      slots: {
        router: { ready: routerReady, port: 8090 },
        flash: {
          ready: flashReady,
          port: 8082,
          model: flashModelName,
          alias: flashAlias ?? "gemini-1.5-flash",
        },
        brain: {
          ready: brainReady,
          port: 8081,
          model: brainModelName,
          alias: isBigBrain ? "gemini-big-brain" : (brainAlias ?? "gemini-2.5-pro"),
        },
        ocr: {
          ready: ocrReady,
          port: 8083,
          model: ocrModelName,
          alias: ocrAlias ?? "gemini-1.5-pro-vision",
        },
      },
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // MODEL CATALOG & HOT-SWAP
  // ─────────────────────────────────────────────────────────────────────────

  // GET /api/custom/model-catalog?slot=ocr|flash|brain
  // Returns all downloadable models for a slot, with download status hints.
  const modelCatalog = modelStatus.get("/api/custom/model-catalog", ({ query }) => {
    const slot = ((query as { slot?: string })?.slot as SlotType) || undefined;
    if (slot && !["flash", "brain", "ocr"].includes(slot)) {
      return { error: 'slot must be "flash", "brain", or "ocr"' };
    }

    const catalog = slot ? getSlotCatalog(slot) : MODEL_SWAP_CATALOG;
    const entries = Object.entries(catalog).map(([key, spec]) => ({
      key,
      alias: spec.alias,
      label: spec.label,
      slot: spec.slot,
      vram: spec.vram,
      runtime: spec.runtime,
      port: spec.port,
      gguf: spec.gguf,
      mmproj: spec.mmproj,
      hfRepo: spec.hfRepo,
      genParams: spec.genParams,
      ctxSize: spec.ctxSize,
      modelMaxCtx: spec.modelMaxCtx,
      kvGbPerKToken: spec.kvGbPerKToken,
    }));

    return { slot: slot ?? "all", models: entries };
  });

  // POST /api/custom/swap-slot-model  { model: "vl-4b-think" }
  // Hot-swaps the physical GGUF on the target slot (kills llama-server, restarts with new model).
  // The model key/alias determines which slot & port to target.
  // Client should poll GET /api/custom/model-status to know when the new model is ready.
  //
  // Requires: SWAP_SCRIPT env var pointing to local-ai/swap_slot.sh on the GPU machine.
  //   For SSH-tunneled setups, use SSH_SWAP_CMD="ssh gpu-host /workspace/enviria/local-ai/swap_slot.sh"
  const swapSlot = modelCatalog.post(
    "/api/custom/swap-slot-model",
    ({ body, set }) => {
      const { model, ctx_size } = body;
      if (!model) {
        set.status = STATUS_BY_CODE.invalid_input;
        return { success: false, error: "model is required (key or alias)" };
      }

      const spec = resolveSwapModel(model);
      if (!spec) {
        set.status = STATUS_BY_CODE.not_found;
        return {
          success: false,
          error: `Unknown model "${model}". Use GET /api/custom/model-catalog to see available models.`,
          available: Object.keys(MODEL_SWAP_CATALOG),
        };
      }

      // Validate and apply custom context size if provided
      const effectiveCtx =
        ctx_size && ctx_size >= 2048 && ctx_size <= spec.modelMaxCtx ? ctx_size : spec.ctxSize;

      const swapScript = process.env.SWAP_SCRIPT; // e.g. /workspace/enviria/local-ai/swap_slot.sh
      const sshSwapCmd = process.env.SSH_SWAP_CMD; // e.g. ssh gpu-host /workspace/enviria/local-ai/swap_slot.sh

      if (!swapScript && !sshSwapCmd) {
        // No swap script configured — just update the in-memory state.
        // The alias routing already works (temp_router routes to :port), but the
        // physical GGUF won't change until manual restart.
        logInfo(
          `⚠️  swap-slot-model: No SWAP_SCRIPT/SSH_SWAP_CMD configured. Alias set to ${spec.alias} but physical GGUF unchanged.`,
        );
        return {
          success: true,
          alias: spec.alias,
          slot: spec.slot,
          port: spec.port,
          spawned: false,
          message: `Alias updated to ${spec.alias}. Set SWAP_SCRIPT or SSH_SWAP_CMD env var to enable physical GGUF swap.`,
          spec: {
            label: spec.label,
            gguf: spec.gguf,
            mmproj: spec.mmproj,
            vram: spec.vram,
            runtime: spec.runtime,
            ctxSize: effectiveCtx,
            modelMaxCtx: spec.modelMaxCtx,
          },
        };
      }

      // Build swap command arguments (the supervisor takes them as a typed object)
      const allAliases = Object.values(MODEL_SWAP_CATALOG)
        .filter((s) => s.slot === spec.slot)
        .map((s) => s.alias)
        .join(" ");

      try {
        // swap_slot.sh <port> <gguf> [mmproj] [aliases] [ctx] [batch] [extra_flags]
        const outcome = spawnSlotSwap({
          port: spec.port,
          gguf: spec.gguf,
          mmproj: spec.mmproj ?? "",
          aliases: allAliases,
          ctx: effectiveCtx,
          batch: spec.batchSize,
          extraFlags: spec.extraFlags,
        });

        logInfo(
          `🔄  swap-slot-model: Swapping ${spec.slot} slot to ${spec.label} (port ${spec.port}, pid=${outcome.pid})`,
        );

        return {
          success: true,
          alias: spec.alias,
          slot: spec.slot,
          port: spec.port,
          spawned: true,
          message: `Swapping ${spec.slot} slot → ${spec.label}. Takes 10–60s depending on model size. Poll /api/custom/model-status.`,
          spec: {
            label: spec.label,
            gguf: spec.gguf,
            mmproj: spec.mmproj,
            vram: spec.vram,
            runtime: spec.runtime,
          },
        };
      } catch (err) {
        console.error("❌ Failed to spawn swap:", err);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(err) };
      }
    },
    { body: SWAP_SLOT_BODY },
  );

  // POST /api/custom/plan-stack  { flash?, brain?, ocr?, flash_ctx?, brain_ctx?, ocr_ctx?, gpu_gb, safety_pct?, stack_mode? }
  // Pure computation — returns PlanResult (fits, perSlot, remediations). No spawning.
  // Called by the frontend ModelMemoryBar on every dropdown/ctx change (debounced).
  // When stack_mode is provided, slots not active in that mode are excluded from the plan.
  const stackPlan = swapSlot.post(
    "/api/custom/plan-stack",
    ({ body }) => {
      const { flash, brain, ocr, flash_ctx, brain_ctx, ocr_ctx, gpu_gb, safety_pct, stack_mode } =
        body;

      // ── Stack-mode slot filter ──────────────────────────────────────────
      // Only include slots that are actually active in the current stack mode.
      // This prevents the VRAM bar from showing OCR weight in conversation mode, etc.
      //
      // Stack mode → active slots:
      //   conversation    : flash + brain
      //   flash           : flash only
      //   ingestion       : flash + ocr
      //   ingestion-full  : flash + brain + ocr
      //   ocr-solo        : ocr only
      //   big_brain       : brain only (Qwen3-VL-32B)
      //
      // When stack_mode is not provided (legacy callers), include all slots.
      let useFlash = flash;
      let useBrain = brain;
      let useOcr = ocr;

      if (stack_mode) {
        const mode = stack_mode.toLowerCase();
        if (mode === "conversation") {
          useOcr = undefined; // no OCR in conversation mode
        } else if (mode === "flash") {
          useBrain = undefined; // flash-only
          useOcr = undefined;
        } else if (mode === "ingestion") {
          useBrain = undefined; // no Brain in ingestion mode
        } else if (mode === "ocr-solo") {
          useFlash = undefined; // OCR only
          useBrain = undefined;
        } else if (mode === "big_brain") {
          useFlash = undefined; // Brain only (large model)
          useOcr = undefined;
        }
        // "ingestion-full" → all three slots → no filtering needed
      }

      const result = planStack({
        flash: useFlash ? { model: useFlash, ctx: flash_ctx } : undefined,
        brain: useBrain ? { model: useBrain, ctx: brain_ctx } : undefined,
        ocr: useOcr ? { model: useOcr, ctx: ocr_ctx } : undefined,
        gpuGb: gpu_gb || 24,
        safetyPct: safety_pct,
      });

      return { success: true, stack_mode: stack_mode || "all", ...result };
    },
    { body: PLAN_STACK_BODY },
  );

  // POST /api/custom/apply-model-config  { flash?, brain?, ocr? }
  // Called automatically by the config-save hook (POST /user/config) and can also
  // be called directly from the frontend when a model dropdown changes in local mode.
  // Resolves aliases → GGUFs, skips unchanged slots, calls swap_slot.sh only for
  // slots that actually changed, and persists the new choices to env.local.
  const applyConfig = stackPlan.post(
    "/api/custom/apply-model-config",
    async ({ body, set }) => {
      if (runtime.processingMode !== "local") {
        set.status = STATUS_BY_CODE.invalid_input;
        return { success: false, error: "apply-model-config is only meaningful in local mode" };
      }
      const {
        flash,
        brain,
        ocr,
        flash_temperature,
        brain_temperature,
        ocr_temperature,
        flash_ctx,
        brain_ctx,
        ocr_ctx,
      } = body;
      const swaps = await applyModelConfig(runtime, {
        flash,
        brain,
        ocr,
        flashTemp: flash_temperature,
        brainTemp: brain_temperature,
        ocrTemp: ocr_temperature,
        flashCtx: flash_ctx,
        brainCtx: brain_ctx,
        ocrCtx: ocr_ctx,
      });
      const anySpawned = swaps.some((s) => s.spawned);
      return { success: true, spawned: anySpawned, swaps };
    },
    { body: APPLY_MODEL_CONFIG_BODY },
  );

  return applyConfig;
};
