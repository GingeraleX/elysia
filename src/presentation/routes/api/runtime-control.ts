/**
 * Runtime control plane: processing mode, GPU stack mode and agent health.
 *
 * The endpoints that change how this process runs. Split out of the 1,047-line
 * `routes/api.ts` as its own registry group: a factory's chained return type is
 * the only place its route literals survive, so each module is mounted on its
 * own by the registry and the parity suite checks it alone against its declared
 * paths.
 */

import { t } from "elysia";
import type { DecoratedApp } from "../../../app/base";
import type { ConfigPort, TenantPort } from "../route-deps";
import { defaultSettings } from "../../../domain/config/defaults";
import { STATUS_BY_CODE } from "../../http/errors";
import { denialResponse } from "../../http/denial";
import {
  resolveCallerScope,
  scopeDepsFor,
  type ScopeDeps,
} from "../../../application/tenancy/caller-scope";
import {
  readTenantMode,
  readTenantModeSettings,
  writeTenantMode,
} from "../../../application/tenancy/tenant-mode";
import {
  ONLINE_CONFIG,
  PROCESSING_MODES,
  isProcessingMode,
  resolveSwapModel,
} from "../../../domain/inference/model-registry";
import { logInfo, logWarn, logError } from "../../../shared/pipeline-logger";
import { STACK_MODES, isStackMode } from "../../../infrastructure/inference/runtime/runtime-state";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import type { RuntimeControlPort } from "./runtime-control-port";
import { providerHost } from "./provider-host";

/**
 * Body schemas for the mode endpoints.
 *
 * These are type declarations as much as validation: Elysia derives the
 * handler's `body` type from the schema. Enum membership stays in the handler
 * because a rejected mode has to answer with the endpoint's own
 * `{ success: false, error }` body and 400, not a generic validation 422.
 */
const TOGGLE_MODE_BODY = t.Object({ mode: t.Optional(t.String()) });

/** An OWNER may name a tenant to inspect; everyone else is pinned to their own. */
const MODE_QUERY = t.Object({ user_id: t.Optional(t.String()) });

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

export const createApiRuntimeRoutes = (
  app: DecoratedApp,
  runtime: RuntimeState,
  control: RuntimeControlPort,
  weaviateService: TenantPort & ConfigPort,
  scope: ScopeDeps = scopeDepsFor(weaviateService),
) => {
  // GET /api/custom/mode-status
  const modeStatus = app.get(
    "/api/custom/mode-status",
    async ({ headers, query }) => {
      // The mode is the caller's tenant's, not the process's: a guest reads
      // cloud (the showcase runs online), an approved account reads its own
      // tenancy, and an OWNER naming ?user_id reads that tenant. The cloud/local
      // metadata below stays deployment-wide — it describes the shared stack.
      const scoped = await resolveCallerScope(
        { authorization: headers.authorization, claimedUserId: query.user_id, action: "read" },
        scope,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);
      const tenantSettings =
        scoped.scope.guest || !scoped.scope.tenantId
          ? { mode: "cloud" as const, showModeSwitch: true }
          : await readTenantModeSettings(
              weaviateService,
              scoped.scope.tenantId,
              runtime.processingMode,
            );
      const mode = tenantSettings.mode;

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
        mode,
        // Whether the tenant's sidebar may offer the local/cloud switch. Read
        // from the tenant's own config, beside the mode: the tenant that turns
        // it off keeps the mode it has, without the control that changes it.
        show_mode_switch: tenantSettings.showModeSwitch,
        // Label follows the configured cloud provider instead of naming one.
        label:
          mode === "cloud"
            ? `☁️ Online — ${ONLINE_CONFIG.BASE_PROVIDER}/${ONLINE_CONFIG.BASE_MODEL}`
            : `🖥️ Offline — ${localDefaults.LOCAL_BASE_MODEL} (local GPU)`,
        isOffline: mode === "local",
        has_cloud_api_keys: hasCloudApiKeys,
        cloud: {
          base_model: ONLINE_CONFIG.BASE_MODEL,
          complex_model: ONLINE_CONFIG.COMPLEX_MODEL,
          embedding_model: "gemini-embedding-001",
          provider: ONLINE_CONFIG.BASE_PROVIDER,
          requires_key: `${(ONLINE_CONFIG.BASE_PROVIDER.split("/")[0] ?? ONLINE_CONFIG.BASE_PROVIDER).toUpperCase()}_API_KEY`,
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
    },
    { query: MODE_QUERY },
  );

  // POST /api/custom/toggle-mode
  const toggleMode = modeStatus.post(
    "/api/custom/toggle-mode",
    async ({ body, set, headers, query }) => {
      const { mode } = body;

      // Validate the value first, so a bad mode keeps the endpoint's own 400
      // shape regardless of who is calling.
      if (!isProcessingMode(mode)) {
        set.status = STATUS_BY_CODE.invalid_input;
        return {
          success: false,
          error: `Invalid mode. Use ${PROCESSING_MODES.map((m) => `"${m}"`).join(" or ")}.`,
        };
      }

      // A write needs an approved account; a guest cannot switch the showcase.
      const scoped = await resolveCallerScope(
        { authorization: headers.authorization, claimedUserId: query.user_id, action: "write" },
        scope,
      );
      if (!scoped.ok) return denialResponse(scoped.denial);
      if (scoped.scope.guest) return denialResponse("unauthenticated");
      if (!scoped.scope.tenantId) return denialResponse("forbidden");

      const previous = await readTenantMode(
        weaviateService,
        scoped.scope.tenantId,
        runtime.processingMode,
      );
      const saved = await writeTenantMode(
        weaviateService,
        scoped.scope.tenantId,
        scoped.scope.userId,
        mode,
      );

      logInfo(`\n🔄 Processing mode changed for ${scoped.scope.tenantId}: ${previous} → ${saved}`);

      return {
        success: true,
        mode: saved,
        label:
          saved === "cloud"
            ? "☁️ Online — Gemini 2.0 Flash + Gemini 2.5 Pro"
            : "🖥️ Offline — Qwen 3.5 Flash + Qwen 3.5 Pro (local GPU)",
      };
    },
    { body: TOGGLE_MODE_BODY, query: MODE_QUERY },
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
      logWarn(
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
      if (control.ingestionActive()) {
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
        logWarn(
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
              logWarn(`⚠️  Stack restart model warnings for mode=${mode}:`, modelWarnings);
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
          logError(
            `⚠️  Router control API returned ${ctrlRes.status} — falling through to SSH/script`,
          );
        } catch (e) {
          logError(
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
        control.spawnStackRestart(mode, modelEnvOverrides);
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
        logError("❌ Failed to spawn stack restart:", err);
        set.status = STATUS_BY_CODE.internal;
        return { success: false, spawn_error: String(err), error: String(err) };
      }
    },
    { body: STACK_MODE_BODY },
  );

  // ─────────────────────────────────────────────────────────────────────────
  // AGENT HEALTH — diagnostic endpoint for the Settings page "Test Connection" flow
  // Tests SSH connectivity and router reachability without triggering a restart.
  // ─────────────────────────────────────────────────────────────────────────

  // GET /api/custom/agent-health
  // Returns whether SSH is reachable, router port is accessible, and which
  // scripts are configured. Use this to diagnose "nothing happens" issues.
  const agentHealth = stackModeControl.get("/api/custom/agent-health", async () => {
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
    const sshProbe = await control.probeSsh(sshAgentsCmd);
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

  return agentHealth;
};
