/**
 * Runtime control plane.
 *
 * Processing mode, GPU stack mode, slot swaps and the model library — the
 * endpoints that change how this process runs, as opposed to the ones that
 * serve tenant data. The mutating handlers still reach `services/runtime/*`
 * directly (a RuntimeControlPort is the next step), so they are not yet
 * substitutable from a test double.
 */

import { t } from "elysia";
import type { DecoratedApp } from "../app/base";
import type { CollectionLifecyclePort, CollectionMetadataPort } from "./route-deps";
import type { SlotType } from "../services/model-registry";
import {
  ONLINE_CONFIG,
  PROVIDER_URLS,
  buildModelsResponse,
  MODEL_SWAP_CATALOG,
  PROCESSING_MODES,
  isProcessingMode,
  resolveSwapModel,
  getSlotCatalog,
  LOCAL_ROUTER_PORTS,
  getDisplayNameForGguf,
} from "../services/model-registry";
import { defaultBackendConfig, defaultFrontendConfig, defaultSettings } from "../config/defaults";
import { ingestionActive } from "../services/slot-state";
import { plan as planStack } from "../services/resource-planner";
import { logInfo } from "../services/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";
import { asJsonObject } from "../http/json-object";
import type { RuntimeState, SlotKey } from "../services/runtime/runtime-state";
import { STACK_MODES, isStackMode } from "../services/runtime/runtime-state";
import { probeSsh, spawnSlotSwap, spawnStackRestart } from "../services/runtime/process-supervisor";
import { applyModelConfig } from "../services/runtime/model-runtime";

/**
 * Body schemas for the control-plane endpoints.
 *
 * These are type declarations as much as validation: Elysia derives the
 * handler's `body` type from the schema, which is what removed the
 * `body as { … }` assertions this file used to carry. Enum membership stays in
 * the handler because a rejected mode has to answer with the endpoint's own
 * `{ success: false, error }` body and 400, not a generic validation 422.
 */
const TOGGLE_MODE_BODY = t.Object({ mode: t.Optional(t.String()) });

const SWAP_SLOT_BODY = t.Object({
  model: t.Optional(t.String()),
  ctx_size: t.Optional(t.Number()),
});

const STACK_MODE_BODY = t.Object({
  mode: t.Optional(t.String()),
  base_model: t.Optional(t.String()),
  complex_model: t.Optional(t.String()),
  ocr_model: t.Optional(t.String()),
  flash_temperature: t.Optional(t.Number()),
  brain_temperature: t.Optional(t.Number()),
  ocr_temperature: t.Optional(t.Number()),
  flash_ctx: t.Optional(t.Number()),
  brain_ctx: t.Optional(t.Number()),
  ocr_ctx: t.Optional(t.Number()),
  force: t.Optional(t.Boolean()),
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

/** Host of a provider's endpoint — "" for providers without a fixed URL (azure). */
function providerHost(provider: string): string {
  const url = PROVIDER_URLS[provider];
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// ─────────────────────────────────────────────────
// RUNTIME STATE — see services/runtime/runtime-state.ts
// Processing mode, stack mode and the per-slot GGUFs used to live here as two
// `let`s and a mutable object, initialised by an `initSlotState()` call at module
// scope. They are a `RuntimeState` instance owned by the composition root now,
// handed to this factory, so importing this module reads nothing and mutates
// nothing.
// ─────────────────────────────────────────────────

export const createApiRoutes = (
  app: DecoratedApp,
  weaviateService: CollectionMetadataPort & CollectionLifecyclePort,
  runtime: RuntimeState,
) => {
  // GET /api/custom/mode-status
  const modeStatus = app.get("/api/custom/mode-status", () => {
    // The values the backend actually resolves for a tenant. Advertising a port
    // or a model this process does not use is how the old :8090/temp_router
    // stayed on the screen months after it stopped existing.
    const localDefaults = defaultSettings();

    // Check whether any cloud API key env var is populated.
    const cloudKeyEnvVars = [
      "ARCANODE_API_KEY",
      "GOOGLE_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENROUTER_API_KEY",
      "GROQ_API_KEY",
      "AZURE_API_KEY",
    ];
    const hasCloudApiKeys = cloudKeyEnvVars.some((k) => {
      const val = process.env[k];
      return typeof val === "string" && val.trim().length > 5;
    });

    return {
      mode: runtime.processingMode,
      // Label follows the configured cloud provider instead of naming one.
      label:
        runtime.processingMode === "cloud"
          ? `☁️ Online — ${ONLINE_CONFIG.BASE_PROVIDER}/${ONLINE_CONFIG.BASE_MODEL}`
          : `🖥️ Offline — ${localDefaults.LOCAL_BASE_MODEL} (local GPU)`,
      isOffline: runtime.processingMode === "local",
      has_cloud_api_keys: hasCloudApiKeys,
      cloud: {
        base_model: ONLINE_CONFIG.BASE_MODEL,
        complex_model: ONLINE_CONFIG.COMPLEX_MODEL,
        embedding_model: "gemini-embedding-001",
        provider: ONLINE_CONFIG.BASE_PROVIDER,
        requires_key: `${ONLINE_CONFIG.BASE_PROVIDER.split("/")[0].toUpperCase()}_API_KEY`,
        api_endpoint: providerHost(ONLINE_CONFIG.BASE_PROVIDER),
      },
      local: {
        base_model: localDefaults.LOCAL_BASE_MODEL,
        complex_model: localDefaults.LOCAL_COMPLEX_MODEL,
        embedding_model: "EmbeddingService (sentence-transformers/all-mpnet-base-v2)",
        provider: "local",
        router_url: localDefaults.LOCAL_MODEL_API_BASE,
        requires_key: null,
        gpu_required: "RTX 3090 / 24GB VRAM",
        vram_agent_mode: "~18 GB",
        vram_ocr_mode: "~16 GB (AI stack paused)",
      },
    };
  });

  // POST /api/custom/toggle-mode
  const toggleMode = modeStatus.post(
    "/api/custom/toggle-mode",
    ({ body, set }) => {
      const { mode } = body;

      if (!isProcessingMode(mode)) {
        set.status = STATUS_BY_CODE.invalid_input;
        return {
          success: false,
          error: `Invalid mode. Use ${PROCESSING_MODES.map((m) => `"${m}"`).join(" or ")}.`,
        };
      }

      const previous = runtime.processingMode;
      runtime.setProcessingMode(mode);

      logInfo(`\n🔄 Processing mode changed: ${previous} → ${runtime.processingMode}`);

      return {
        success: true,
        mode: runtime.processingMode,
        label:
          runtime.processingMode === "cloud"
            ? "☁️ Online — Gemini 2.0 Flash + Gemini 2.5 Pro"
            : "🖥️ Offline — Qwen 3.5 Flash + Qwen 3.5 Pro (local GPU)",
      };
    },
    { body: TOGGLE_MODE_BODY },
  );

  // GET /api/custom/stack-mode — current GPU stack state + control-plane config status
  const stackModeStatus = toggleMode.get("/api/custom/stack-mode", () => {
    const agentsScript = process.env.AGENTS_SCRIPT;
    const sshAgentsCmd = process.env.SSH_AGENTS_CMD;
    const swapScript = process.env.SWAP_SCRIPT;
    const sshSwapCmd = process.env.SSH_SWAP_CMD;
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");

    // Warn when both are set — SSH takes precedence, AGENTS_SCRIPT is silently ignored
    if (agentsScript && sshAgentsCmd) {
      console.warn(
        "⚠️  Both AGENTS_SCRIPT and SSH_AGENTS_CMD are set. SSH_AGENTS_CMD takes priority — AGENTS_SCRIPT is ignored.",
      );
    }

    return {
      stack_mode: runtime.stackMode,
      label:
        {
          conversation: "💬 Conversation — Flash:8082 + Brain:8081",
          ingestion: "📥 Ingestion — Flash:8082 + OCR-VL:8083 (Brain skipped)",
          "ingestion-full": "📥 Ingestion Full — Flash:8082 + Brain:8081 + OCR-VL:8083",
          "ocr-solo": "📄 OCR-Solo — OCR-VL:8083 only",
          flash: "⚡ Flash-only — Flash:8082",
          big_brain: "🧠 Big Brain — Qwen3-VL-32B solo (all aliases, 128k, vision+thinking)",
        }[runtime.stackMode] ?? runtime.stackMode,
      big_brain_active: runtime.stackMode === "big_brain",
      // ── Control-plane configuration status ───────────────────────────────
      scripts_configured: !!(agentsScript || sshAgentsCmd || agentsRouterCtrl),
      ssh_mode: !!sshAgentsCmd,
      swap_configured: !!(swapScript || sshSwapCmd || agentsRouterCtrl),
      router_control_configured: !!agentsRouterCtrl,
    };
  });

  // POST /api/custom/stack-mode  { mode, base_model?, complex_model?, ocr_model? }
  // Spawns start_agents.sh with the requested mode (fire-and-forget, returns immediately).
  // Accepts optional model alias overrides from Settings — translated to GGUF filenames
  // via MODEL_SWAP_CATALOG and passed as FLASH_MODEL / BRAIN_MODEL / OCR_MODEL env vars.
  // Set AGENTS_SCRIPT env var for local bash execution, or SSH_AGENTS_CMD for remote GPU machines:
  //   AGENTS_SCRIPT=/workspace/enviria/local-ai/start_agents.sh          ← local / WSL
  //   SSH_AGENTS_CMD=ssh c01-ts /workspace/enviria/local-ai/start_agents.sh  ← remote over SSH
  const stackModeControl = stackModeStatus.post(
    "/api/custom/stack-mode",
    async ({ body, set }) => {
      const {
        mode,
        base_model,
        complex_model,
        ocr_model,
        flash_temperature,
        brain_temperature,
        ocr_temperature,
        flash_ctx,
        brain_ctx,
        ocr_ctx,
        force,
      } = body;

      if (!isStackMode(mode)) {
        set.status = STATUS_BY_CODE.invalid_input;
        return {
          success: false,
          error: `mode must be ${STACK_MODES.map((m) => `"${m}"`).join(" | ")}`,
        };
      }

      // ── Ingestion lock — block stack restarts while ingestion is running ──
      if (ingestionActive) {
        set.status = STATUS_BY_CODE.conflict;
        return {
          success: false,
          error: "Ingestion is in progress — cannot restart stack until it completes.",
        };
      }

      // ── Skip-if-same-mode (no overrides → no restart needed) ──────────────
      // `force: true` bypasses the skip — needed when the UI detects slots are
      // "Not running" but the backend already thinks it's in the requested mode
      // (e.g. initial page load where runtime.stackMode defaulted to "conversation").
      if (!force && mode === runtime.stackMode && !base_model && !complex_model && !ocr_model) {
        return {
          success: true,
          stack_mode: runtime.stackMode,
          spawned: false,
          message: `Already in ${mode} mode — no restart needed.`,
        };
      }

      // ── Resolve optional model alias overrides → GGUF filenames ──────────
      const flashSpec = base_model ? resolveSwapModel(base_model) : null;
      const brainSpec = complex_model ? resolveSwapModel(complex_model) : null;
      const ocrSpec = ocr_model ? resolveSwapModel(ocr_model) : null;

      const modelEnvOverrides: Record<string, string> = {};
      if (flashSpec?.gguf) modelEnvOverrides["FLASH_MODEL"] = flashSpec.gguf;
      // Brain is not loaded in ingestion / ocr-solo modes — don't pass BRAIN_MODEL or it
      // confuses start_agents.sh env-snapshot logic and wastes SSH command space.
      const brainStarted = mode !== "ingestion" && mode !== "ocr-solo";
      if (brainSpec?.gguf && brainStarted) modelEnvOverrides["BRAIN_MODEL"] = brainSpec.gguf;
      // In big_brain mode, the complex model IS the big brain — pass as BIG_BRAIN_MODEL
      // so start_agents.sh loads the user's chosen complex model instead of the default 32B.
      if (mode === "big_brain" && brainSpec?.gguf) {
        modelEnvOverrides["BIG_BRAIN_MODEL"] = brainSpec.gguf;
        if (brainSpec.mmproj) modelEnvOverrides["BIG_BRAIN_MMPROJ"] = brainSpec.mmproj;
      }
      if (ocrSpec?.gguf) modelEnvOverrides["OCR_MODEL"] = ocrSpec.gguf;
      if (ocrSpec?.mmproj) modelEnvOverrides["OCR_MMPROJ"] = ocrSpec.mmproj;
      // Inference tuning — temperature and context window
      if (flash_temperature !== undefined)
        modelEnvOverrides["FLASH_TEMP"] = String(flash_temperature);
      if (brain_temperature !== undefined)
        modelEnvOverrides["BRAIN_TEMP"] = String(brain_temperature);
      if (ocr_temperature !== undefined) modelEnvOverrides["OCR_TEMP"] = String(ocr_temperature);
      if (flash_ctx !== undefined) modelEnvOverrides["FLASH_CTX"] = String(flash_ctx);
      if (brain_ctx !== undefined) modelEnvOverrides["BRAIN_CTX"] = String(brain_ctx);
      if (ocr_ctx !== undefined) modelEnvOverrides["OCR_CTX"] = String(ocr_ctx);

      if (Object.keys(modelEnvOverrides).length > 0) {
        logInfo("📦  Model overrides for stack restart:", modelEnvOverrides);
      }

      const agentsScript = process.env.AGENTS_SCRIPT; // e.g. /workspace/enviria/local-ai/start_agents.sh
      const sshAgentsCmd = process.env.SSH_AGENTS_CMD; // e.g. ssh c01-ts /workspace/enviria/local-ai/start_agents.sh
      const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");

      // Warn loudly — both set is a misconfiguration (SSH takes precedence, local is ignored)
      if (agentsScript && sshAgentsCmd) {
        console.warn(
          "⚠️  POST /api/custom/stack-mode: Both AGENTS_SCRIPT and SSH_AGENTS_CMD are set. SSH_AGENTS_CMD is used; AGENTS_SCRIPT is ignored.",
        );
      }

      // ── Priority 1: Router control API (Docker — backend can't SSH to host) ──
      if (agentsRouterCtrl) {
        try {
          const ctrlRes = await fetch(`${agentsRouterCtrl}/control/restart-stack`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode, ...modelEnvOverrides }),
            signal: AbortSignal.timeout(5000),
          });
          if (ctrlRes.ok) {
            const ctrlBody = (await ctrlRes.json()) as Record<string, unknown>;
            runtime.setStackMode(mode);
            const modelWarnings = Array.isArray(ctrlBody.model_warnings)
              ? (ctrlBody.model_warnings as string[])
              : [];
            if (modelWarnings.length > 0) {
              console.warn(`⚠️  Stack restart model warnings for mode=${mode}:`, modelWarnings);
            }
            return {
              success: true,
              stack_mode: runtime.stackMode,
              spawned: !!ctrlBody.spawned,
              scripts_configured: true,
              ssh_mode: false,
              message: String(ctrlBody.message ?? `Stack restart via router control API`),
              model_warnings: modelWarnings,
            };
          }
          console.error(
            `⚠️  Router control API returned ${ctrlRes.status} — falling through to SSH/script`,
          );
        } catch (e) {
          console.error(
            "⚠️  Router control API unreachable — falling through to SSH/script:",
            String(e),
          );
        }
        // If router control was the only option (Docker deploy — no SSH/script fallback),
        // don't silently succeed. Return a clear error so the frontend can guide the user.
        if (!agentsScript && !sshAgentsCmd) {
          runtime.setStackMode(mode);
          return {
            success: false,
            stack_mode: runtime.stackMode,
            spawned: false,
            scripts_configured: true,
            router_control_configured: true,
            error:
              "Router control API unreachable — is temp_router.py running? Start it with: cd /workspace/enviria/local-ai && python3 temp_router.py",
          };
        }
      }

      if (!agentsScript && !sshAgentsCmd) {
        runtime.setStackMode(mode);
        return {
          success: true,
          stack_mode: runtime.stackMode,
          spawned: false,
          scripts_configured: false,
          message:
            "State updated in memory only. Set SSH_AGENTS_CMD (remote GPU) or AGENTS_SCRIPT (local GPU) in backend/.env to enable automatic stack restart.",
        };
      }

      try {
        // SSH or local script; the supervisor owns the command building and the
        // detached/unref'd launch, so this route only decides and reports.
        spawnStackRestart(mode, modelEnvOverrides);
        runtime.setStackMode(mode);
        return {
          success: true,
          stack_mode: runtime.stackMode,
          spawned: true,
          scripts_configured: true,
          ssh_mode: !!sshAgentsCmd,
          message: `Stack restarting in ${mode} mode — takes 30–90 s. Poll /api/custom/model-status to track slot readiness.`,
        };
      } catch (err) {
        console.error("❌ Failed to spawn stack restart:", err);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, spawn_error: String(err), error: String(err) };
      }
    },
    { body: STACK_MODE_BODY },
  );

  // GET /api/custom/model-status
  // Probes local inference via temp_router /v1/models (works over SSH tunnel).
  // Cloud mode: returns configured model names immediately (always "ready").
  const modelStatus = stackModeControl.get("/api/custom/model-status", async () => {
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
            if (info.ready && info.models.length > 0) {
              // The first model ID from llama-server /v1/models is the --alias value
              // which maps to a GGUF via MODEL_SWAP_CATALOG
              const spec = resolveSwapModel(info.models[0]);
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
  // AGENT HEALTH — diagnostic endpoint for the Settings page "Test Connection" flow
  // Tests SSH connectivity and router reachability without triggering a restart.
  // ─────────────────────────────────────────────────────────────────────────

  // GET /api/custom/agent-health
  // Returns whether SSH is reachable, router port is accessible, and which
  // scripts are configured. Use this to diagnose "nothing happens" issues.
  const agentHealth = modelStatus.get("/api/custom/agent-health", async () => {
    const agentsScript = process.env.AGENTS_SCRIPT;
    const sshAgentsCmd = process.env.SSH_AGENTS_CMD;
    const swapScript = process.env.SWAP_SCRIPT;
    const sshSwapCmd = process.env.SSH_SWAP_CMD;
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");
    const localBase = (process.env.LOCAL_MODEL_API_BASE ?? "http://127.0.0.1:8090/v1")
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/, "");

    const sshMode = !!sshAgentsCmd;
    const scriptsConfigured = !!(agentsScript || sshAgentsCmd || agentsRouterCtrl);
    const swapConfigured = !!(swapScript || sshSwapCmd || agentsRouterCtrl);

    // 1. Test router reachability (2-second timeout)
    let routerReachable = false;
    let routerError: string | null = null;
    try {
      const r = await fetch(`${localBase}/models`, { signal: AbortSignal.timeout(2000) });
      routerReachable = r.ok;
      if (!r.ok) routerError = `HTTP ${r.status}`;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const isDockerDeploy =
        !!agentsRouterCtrl ||
        (process.env.LOCAL_MODEL_API_BASE ?? "").includes("host.docker.internal");
      routerError =
        msg.includes("ECONNREFUSED") || msg.includes("connect")
          ? isDockerDeploy
            ? `Router unreachable — is start_agents.sh running on the host? (port 8090 not responding via host.docker.internal)`
            : `Connection refused — open the SSH tunnel: ssh -N -L 8090:localhost:8090 c01-ts`
          : `Probe failed: ${msg}`;
    }

    // 2. Test SSH connectivity (fire-and-forget echo test, 3-second timeout)
    const sshProbe = await probeSsh(sshAgentsCmd);
    const sshReachable = sshProbe.reachable;
    const sshError = sshProbe.error;

    // 3. Test router control reachability (if configured)
    let routerCtrlReachable: boolean | null = null;
    let routerCtrlError: string | null = null;
    if (agentsRouterCtrl) {
      try {
        const r = await fetch(`${agentsRouterCtrl}/health`, { signal: AbortSignal.timeout(2000) });
        routerCtrlReachable = r.ok;
        if (!r.ok) routerCtrlError = `HTTP ${r.status}`;
      } catch (e: unknown) {
        routerCtrlReachable = false;
        routerCtrlError = e instanceof Error ? e.message : String(e);
      }
    }

    // 4. Build human-readable hints for the Settings UI
    const hints: string[] = [];
    if (!scriptsConfigured) {
      hints.push(
        "Set AGENTS_ROUTER_CONTROL_URL (Docker), SSH_AGENTS_CMD (remote GPU), or AGENTS_SCRIPT (local) in backend/.env",
      );
    }
    if (!swapConfigured) {
      hints.push(
        "Set AGENTS_ROUTER_CONTROL_URL, SSH_SWAP_CMD, or SWAP_SCRIPT in backend/.env to enable hot-swap",
      );
    }
    if (sshMode && sshReachable === false) {
      hints.push(`SSH unreachable: ${sshError ?? "unknown error"}`);
    }
    if (agentsRouterCtrl && routerCtrlReachable === false) {
      hints.push(
        `Router control API unreachable: ${routerCtrlError ?? "unknown error"} — is temp_router.py running on the host?`,
      );
    }
    if (!routerReachable) {
      const isDockerDeploy =
        !!agentsRouterCtrl ||
        (process.env.LOCAL_MODEL_API_BASE ?? "").includes("host.docker.internal");
      hints.push(
        routerError ??
          (isDockerDeploy
            ? "Router not reachable — run start_agents.sh on the host (port 8090 must be listening)"
            : "Router not reachable — check LOCAL_MODEL_API_BASE and SSH tunnel"),
      );
    }
    if (agentsScript && sshAgentsCmd) {
      hints.push(
        "⚠️  Both AGENTS_SCRIPT and SSH_AGENTS_CMD are set — SSH_AGENTS_CMD wins, AGENTS_SCRIPT is ignored",
      );
    }

    return {
      ok: scriptsConfigured && (sshMode ? sshReachable === true : true) && routerReachable,
      processing_mode: runtime.processingMode,
      stack_mode: runtime.stackMode,
      scripts_configured: scriptsConfigured,
      swap_configured: swapConfigured,
      ssh_mode: sshMode,
      ssh_reachable: sshReachable,
      ssh_error: sshError ?? undefined,
      ssh_host: sshAgentsCmd ? sshAgentsCmd.trim().split(/\s+/)[1] : null,
      router_url: localBase,
      router_reachable: routerReachable,
      router_error: routerError ?? undefined,
      router_control_configured: !!agentsRouterCtrl,
      router_control_url: agentsRouterCtrl ?? null,
      router_control_reachable: routerCtrlReachable,
      router_control_error: routerCtrlError ?? undefined,
      hints,
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // MODEL CATALOG & HOT-SWAP
  // ─────────────────────────────────────────────────────────────────────────

  // GET /api/custom/model-catalog?slot=ocr|flash|brain
  // Returns all downloadable models for a slot, with download status hints.
  const modelCatalog = agentHealth.get("/api/custom/model-catalog", ({ query }) => {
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

  // DELETE /api/custom/delete/:collection_name
  // Mirrors remote/features/delete_collection.py
  const deleteCollection = applyConfig.delete(
    "/api/custom/delete/:collection_name",
    async ({ params, set }) => {
      const { collection_name } = params;
      logInfo(`\n🗑️  CUSTOM DELETE COLLECTION: ${collection_name}`);

      try {
        // 1. Delete the Analysis metadata object
        await weaviateService.deleteCollectionMetadata(collection_name).catch(() => null);

        // 2. Delete the Collection registry object so it doesn't re-appear
        await weaviateService.deleteCollectionRegistryEntry(collection_name).catch(() => null);

        // 3. Delete the actual Weaviate data class (all vectors/objects)
        await weaviateService.deleteWeaviateClass(collection_name).catch(() => null);

        logInfo(`✅ Collection deleted: ${collection_name}`);
        // Return status:"success" to match the frontend check in deleteCollection.ts
        return {
          status: "success",
          message: `Collection "${collection_name}" deleted`,
          deleted: collection_name,
          error: "",
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("❌ Error deleting collection:", msg);
        set.status = STATUS_BY_CODE.internal;
        return { status: "error", message: msg, error: msg };
      }
    },
  );

  // POST /api/default_config
  // Returns system defaults merged with any request body overrides.
  // Mirrors the config shape expected by the frontend importer.
  // The overrides are caller-chosen keys, so the body is checked as an object
  // (`asJsonObject`) instead of through a schema that would reshape a stray array.
  return deleteCollection.post("/api/default_config", ({ body, set }) => {
    const overrides = asJsonObject(body ?? {});
    if (!overrides) {
      set.status = 422;
      return { error: "Request body must be a JSON object" };
    }

    const defaults = {
      processing_mode: runtime.processingMode,
      cloud: {
        model: ONLINE_CONFIG.BASE_MODEL,
        embedding_model: "gemini-embedding-001",
        generative_model: ONLINE_CONFIG.COMPLEX_MODEL,
        api_endpoint: providerHost(ONLINE_CONFIG.BASE_PROVIDER),
      },
      local: {
        ocr_model: "unsloth/DeepSeek-OCR-2",
        extraction_model: "gpt-3.5-turbo", // alias → Qwen 3 4B via temp_router
        ocr_url: "http://localhost:8082/v1/chat/completions",
        router_url: "http://localhost:8090/v1/chat/completions",
        vectorizer: "none",
      },
      weaviate: {
        host: process.env.WEAVIATE_HOST ?? "localhost",
        port: parseInt(process.env.WEAVIATE_PORT ?? "8080"),
        grpc_port: parseInt(process.env.WEAVIATE_GRPC_PORT ?? "50051"),
      },
      backend_config: defaultBackendConfig("default"),
      frontend_config: defaultFrontendConfig(),
      available_models: buildModelsResponse(),
    };

    return { ...defaults, ...overrides };
  });
};

export default createApiRoutes;
