/**
 * Multi-Tenancy API Routes
 * 
 * These routes demonstrate multi-tenancy patterns
 * All main endpoints are in index.ts
 * This file is reserved for future API organization
 */

import { Elysia } from "elysia";
import { spawn } from "child_process";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { WeaviateService } from "../weaviate/service";
import { ProcessingMode, buildModelsResponse, MODEL_SWAP_CATALOG, resolveSwapModel, getSlotCatalog, SlotType, LOCAL_ROUTER_PORTS, LOCAL_MODEL_DISPLAY_NAMES, getDisplayNameForGguf, ARCANODE_LOCAL_PROVIDER, ARCANODE_LOCAL_MODEL, arcanodeBase, arcanodeApiKey, arcanodeLocalCatalog, isArcanodeProvider, resolveModelEndpoint } from "../services/modelRegistry";
import { defaultBackendConfig, defaultFrontendConfig } from "../config/defaults";
import { ingestionActive } from "../services/slotState";
import { plan as planStack, type PlanResult } from "../services/ResourcePlanner";

// ─────────────────────────────────────────────────
// SHARED STATE
// In production this should be stored in a DB or env; for now in-memory.
// ─────────────────────────────────────────────────
let processingMode: ProcessingMode = (process.env.PROCESSING_MODE as ProcessingMode) ?? "cloud";

export type StackMode = "conversation" | "ingestion" | "ingestion-full" | "ocr-solo" | "big_brain" | "flash";
let stackMode: StackMode = "conversation";

export { processingMode, stackMode };

/**
 * Bearer for the configured inference endpoint.
 *
 * The default endpoint is the llm.arcanode.io gateway, which rejects anonymous
 * requests — without this header every probe below reports "not reachable".
 * temp_router ignores auth, so an empty object is equally fine for the GPU stack.
 */
function inferenceAuthHeaders(): Record<string, string> {
  const key = process.env.LOCAL_API_KEY || process.env.MODEL_API_KEY;
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/**
 * Which offline target the server should report on when a caller does not say.
 *
 * The Settings page passes the provider it is showing; everything else (health
 * checks, older clients, plain polls) falls back to the configured env provider
 * so a gateway-only deployment never reports GPU slots as "Not running".
 */
function effectiveLocalProvider(explicit?: string | null): string {
  if (explicit) return explicit;
  return process.env.LOCAL_BASE_PROVIDER || process.env.LOCAL_COMPLEX_PROVIDER || "local";
}

/**
 * Status for the Arcanode gateway offline target.
 *
 * Deliberately NOT the GPU probe: there is no temp_router, no :8081/:8082/:8083
 * and nothing to restart — one llama.cpp instance on c01 sits behind the
 * gateway, addressed by a pinned model id. `slots` is returned empty so callers
 * typed against the GPU shape keep working.
 */
async function arcanodeStatus(provider: string) {
  const base    = arcanodeBase();
  const key     = arcanodeApiKey();
  const catalog = arcanodeLocalCatalog();

  let reachable = false;
  let gatewayError: string | null = null;
  const live: string[] = [];
  try {
    const r = await fetch(`${base}/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    reachable = r.ok;
    if (!r.ok) gatewayError = `Gateway returned HTTP ${r.status}`;
    else {
      const data = await r.json();
      for (const item of (data.data ?? data.models ?? []) as Array<{ id?: string } | string>) {
        const id = typeof item === "object" ? item.id : item;
        if (id) live.push(id);
      }
    }
  } catch (e: unknown) {
    gatewayError = e instanceof Error ? e.message : String(e);
  }

  // Curated ids the gateway actually recognises. When the probe failed we cannot
  // confirm any of them, so the catalog is reported as-is with ready=false.
  const available = reachable ? catalog.filter((id) => live.includes(id)) : [];

  return {
    mode: "local" as const,
    target: "arcanode",
    provider,
    api_base: base,
    ready: reachable && available.length > 0,
    gateway_reachable: reachable,
    gateway_error: gatewayError ?? undefined,
    key_configured: !!key,
    model: available[0] ?? ARCANODE_LOCAL_MODEL,
    models: catalog,
    available_models: available,
    live_catalog_size: live.length,
    slots: {},
  };
}

// ── Slot state: tracks which GGUF is currently loaded on each port. ──────────
// Source of truth for "what's running now" — avoids unnecessary swaps when the
// user saves Settings with no model change.
// Initialised from AGENTS_ENV_FILE (or derived from AGENTS_SCRIPT path) at
// module load; updated in-memory on every successful applyModelConfig call.
const slotState: { flash: string; brain: string; ocr: string } = {
  flash: "Qwen3.5-4B-Q4_K_M.gguf",               // start_agents.sh FLASH_MODEL default
  brain: "Qwen3.5-9B-Q4_K_M.gguf",                // start_agents.sh BRAIN_MODEL default
  ocr:   "Qwen3-VL-8B-Thinking-UD-Q4_K_XL.gguf",  // start_agents.sh OCR_MODEL default
};

/** Derive env.local path from configured env vars. */
function resolveEnvLocalPath(): string | null {
  if (process.env.AGENTS_ENV_FILE) return process.env.AGENTS_ENV_FILE;
  if (process.env.AGENTS_SCRIPT)
    return process.env.AGENTS_SCRIPT.replace(/\/[^/]+$/, "/env.local");
  return null;
}

/** Read FLASH_MODEL / BRAIN_MODEL / OCR_MODEL from env.local on startup. */
function initSlotState(): void {
  const envFile = resolveEnvLocalPath();
  if (!envFile || !existsSync(envFile)) return;
  try {
    const content = readFileSync(envFile, "utf8");
    const parse = (key: string) =>
      content.match(new RegExp(`^${key}=(.+)`, "m"))?.[1]?.trim();
    const flash = parse("FLASH_MODEL");
    const brain = parse("BRAIN_MODEL");
    const ocr   = parse("OCR_MODEL");
    if (flash) slotState.flash = flash;
    if (brain) slotState.brain = brain;
    if (ocr)   slotState.ocr   = ocr;
    console.log(`📋  slotState initialised from env.local — flash=${slotState.flash} brain=${slotState.brain} ocr=${slotState.ocr}`);
  } catch { /* ignore parse errors — fall back to defaults */ }
}
initSlotState();

/** Upsert KEY=VALUE in a local file. Creates the file if absent. */
function upsertEnvVarLocal(filePath: string, key: string, value: string): void {
  let content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*`, "m");
  if (re.test(content)) {
    content = content.replace(re, line);
  } else {
    content = content.endsWith("\n") ? `${content}${line}\n` : `${content}\n${line}\n`;
  }
  writeFileSync(filePath, content, "utf8");
}

/**
 * Write model vars to env.local on the agent machine.
 * - Local (AGENTS_SCRIPT or AGENTS_ENV_FILE): writes directly via fs.
 * - SSH (SSH_AGENTS_CMD):  derives remote path from the script path and runs
 *   an inline sed/echo command — no external files, no quoting hazard.
 *   GGUF filenames are alphanumeric + [._-] so the sed delimiter | is safe.
 */
async function writeEnvLocal(vars: Record<string, string>): Promise<void> {
  if (Object.keys(vars).length === 0) return;

  const sshAgentsCmd = process.env.SSH_AGENTS_CMD?.trim();
  const localEnvFile = resolveEnvLocalPath();

  if (localEnvFile && !sshAgentsCmd) {
    // Local mode — write directly
    for (const [k, v] of Object.entries(vars)) upsertEnvVarLocal(localEnvFile, k, v);
    return;
  }

  if (sshAgentsCmd) {
    // SSH mode: derive remote env.local from the remote script path
    const parts = sshAgentsCmd.split(/\s+/);
    const sshBin     = parts[0];
    const sshHost    = parts[1];
    const remotePath = parts.slice(2)[0] ?? "";
    const remoteDir  = remotePath.replace(/\/[^/]+$/, "");
    const remoteFile = `${remoteDir}/env.local`;
    // Build one compound command — one sed/echo per var joined by &&
    const cmds = Object.entries(vars)
      .map(([k, v]) =>
        `grep -q "^${k}=" "${remoteFile}" 2>/dev/null ` +
        `&& sed -i "s|^${k}=.*|${k}=${v}|" "${remoteFile}" ` +
        `|| echo "${k}=${v}" >> "${remoteFile}"`)
      .join(" && ");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(sshBin, [sshHost, cmds], { stdio: "ignore" });
      child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`writeEnvLocal SSH exit ${code}`)));
      child.on("error", reject);
    });
    return;
  }

  console.warn("⚠️  writeEnvLocal: no AGENTS_ENV_FILE / AGENTS_SCRIPT / SSH_AGENTS_CMD configured — env.local not updated");
}

export type SlotKey = "flash" | "brain" | "ocr";

/**
 * Sync slotState from a tenant config's settings object.
 *
 * Called after any config load or save so that applyModelConfig can correctly
 * skip slots that already have the right model loaded, preventing spurious
 * restarts when the user just saves settings without changing any model.
 *
 * Only updates slots where the settings specify a recognised alias/key.
 * Slots with no setting (null/empty) are left as-is.
 */
export function syncSlotState(settings?: Record<string, unknown>): void {
  if (!settings) return;

  const baseAlias    = (settings.LOCAL_BASE_MODEL    as string) || "";
  const complexAlias = (settings.LOCAL_COMPLEX_MODEL as string) || "";
  const ocrAlias     = (settings.LOCAL_OCR_MODEL     as string) || complexAlias;

  const flashSpec = baseAlias    ? resolveSwapModel(baseAlias)    : null;
  const brainSpec = complexAlias ? resolveSwapModel(complexAlias) : null;
  const ocrSpec   = ocrAlias     ? resolveSwapModel(ocrAlias)     : null;

  if (flashSpec?.gguf) slotState.flash = flashSpec.gguf;
  if (brainSpec?.gguf) slotState.brain = brainSpec.gguf;
  if (ocrSpec?.gguf)   slotState.ocr   = ocrSpec.gguf;
}

/**
 * Apply user model config: resolve aliases → GGUFs, skip unchanged slots,
 * call swap_slot.sh only for changed slots, write env.local for persistence.
 *
 * Fire-and-forget safe: spawned child processes are detached and unref'd.
 * Returns per-slot result so callers can surface feedback to the UI.
 *
 * Slot-port contract: flash→8082, brain→8081, ocr→8083 always.
 * The catalog entry's port is ignored — the user's intended slot determines
 * which port is restarted. This allows assigning any GGUF to any slot.
 *
 * Temp/ctx: when provided, applied as extra_flags/ctx to swap_slot.sh so
 * the newly spawned llama-server starts with the user's configured values.
 */
export async function applyModelConfig(opts: {
  flash?: string;  // Gemini alias or catalog key, e.g. "gemini-1.5-flash-8b"
  brain?: string;
  ocr?:   string;
  // Per-slot inference overrides — applied even when only temp/ctx changed (GGUF unchanged)
  flashTemp?: number; brainTemp?: number; ocrTemp?: number;
  flashCtx?:  number; brainCtx?:  number; ocrCtx?:  number;
}): Promise<Array<{ slot: SlotKey; spawned: boolean; message: string }>> {
  const results: Array<{ slot: SlotKey; spawned: boolean; message: string }> = [];
  const swapScript       = process.env.SWAP_SCRIPT;
  const sshSwapCmd       = process.env.SSH_SWAP_CMD;
  const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");

  // Slot → physical port (always fixed, regardless of catalog entry)
  const SLOT_PORT: Record<SlotKey, number> = { flash: 8082, brain: 8081, ocr: 8083 };

  // All aliases registered for a slot — used so the server accepts every routing alias after swap
  const allAliasesForSlot = (slot: SlotKey): string =>
    Object.values(MODEL_SWAP_CATALOG).filter(s => s.slot === slot).map(s => s.alias).join(" ");

  const slotsToCheck: Array<{
    key: SlotKey; alias?: string; temp?: number; ctx?: number
  }> = [
    { key: "flash", alias: opts.flash, temp: opts.flashTemp, ctx: opts.flashCtx },
    { key: "brain", alias: opts.brain, temp: opts.brainTemp, ctx: opts.brainCtx },
    { key: "ocr",   alias: opts.ocr,   temp: opts.ocrTemp,   ctx: opts.ocrCtx  },
  ];

  const envUpdates: Record<string, string> = {};

  for (const { key, alias, temp, ctx } of slotsToCheck) {
    if (!alias && temp === undefined && ctx === undefined) continue;

    // Resolve GGUF from alias — if no alias given, use whatever is currently in slotState
    let spec = alias ? resolveSwapModel(alias) : null;
    if (alias && !spec) {
      results.push({ slot: key, spawned: false, message: `Unknown model "${alias}" — skipped` });
      continue;
    }

    // big_brain absorbs flash + ocr — only the brain slot (which IS the big brain model)
    // and temp/ctx changes are valid. Flash is not loaded in brain mode.
    if (stackMode === "big_brain" && key === "flash") {
      results.push({ slot: key, spawned: false, message: "Brain mode active — flash slot not loaded, swap skipped" });
      continue;
    }


    // Use the GGUF from spec if available, else keep current slotState GGUF (temp/ctx-only change)
    const targetGguf  = spec?.gguf  ?? slotState[key];
    const targetMmproj = spec?.mmproj ?? null;

    // Skip if GGUF unchanged AND no temp/ctx override requested
    const ggufChanged = slotState[key] !== targetGguf;
    const paramChanged = temp !== undefined || ctx !== undefined;
    if (!ggufChanged && !paramChanged) {
      results.push({ slot: key, spawned: false, message: `Slot ${key} already running ${targetGguf} with same params — skipped` });
      continue;
    }


    // Use the SLOT's natural port (flash=8082, brain=8081, ocr=8083) — NOT spec.port.
    // This allows assigning any GGUF to any slot (e.g. a 2B model as the "brain").
    const targetPort = SLOT_PORT[key];
    const slotAliases = allAliasesForSlot(key);

    // Build effective ctx and extra_flags, incorporating user overrides
    const effectiveCtx   = ctx   ?? spec?.ctxSize   ?? 32768;
    const effectiveBatch = spec?.batchSize ?? 512;
    const tempFlag       = temp !== undefined ? ` --temp ${temp}` : "";
    const effectiveFlags = `${spec?.extraFlags ?? ""}${tempFlag}`.trim();

    const envKey = key === "flash" ? "FLASH_MODEL" : key === "brain" ? "BRAIN_MODEL" : "OCR_MODEL";
    const label  = spec?.label ?? targetGguf;

    // In big_brain mode, brain slot IS the big brain — persist to both BRAIN_MODEL and BIG_BRAIN_MODEL
    const extraEnvKeys: Record<string, string> = {};
    if (stackMode === "big_brain" && key === "brain") {
      extraEnvKeys["BIG_BRAIN_MODEL"] = targetGguf;
      if (targetMmproj) extraEnvKeys["BIG_BRAIN_MMPROJ"] = targetMmproj;
    }

    // ── Priority 1: Router control API — same-machine or Docker deploy ──────
    // When AGENTS_ROUTER_CONTROL_URL is set, the backend calls temp_router.py's
    // /control/restart-stack which runs start_agents.sh directly on the same host.
    // This is the recommended path when frontend + backend + local-ai all run on
    // the inference machine (no SSH needed, Start button works immediately).
    if (agentsRouterCtrl) {
      try {
        const ctrlRes = await fetch(`${agentsRouterCtrl}/control/swap-slot`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            port:        targetPort,
            model:       targetGguf,
            mmproj:      targetMmproj ?? "",
            aliases:     slotAliases,
            ctx:         effectiveCtx,
            batch:       effectiveBatch,
            extra_flags: effectiveFlags,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (ctrlRes.ok) {
          const ctrlBody = await ctrlRes.json() as Record<string, unknown>;
          slotState[key] = targetGguf;
          envUpdates[envKey] = targetGguf;
          Object.assign(envUpdates, extraEnvKeys);
          if (targetMmproj) envUpdates["OCR_MMPROJ"] = targetMmproj;
          console.log(`🔄  applyModelConfig (router ctrl): ${key}→:${targetPort}  ${label}`);
          results.push({
            slot: key, spawned: !!(ctrlBody.spawned),
            message: String(ctrlBody.message ?? `Swapping ${key} → ${label} via router control`),
          });
          continue;
        }
        console.error(`⚠️  Router control API returned ${ctrlRes.status} for ${key} swap — falling through to SSH/script`);
      } catch (e) {
        console.error(`⚠️  Router control swap unreachable for ${key} — falling through:`, String(e));
      }
    }

    // No swap script configured — update in-memory + env.local so next restart picks it up
    if (!swapScript && !sshSwapCmd) {
      slotState[key] = targetGguf;
      envUpdates[envKey] = targetGguf;
      Object.assign(envUpdates, extraEnvKeys);
      if (targetMmproj) envUpdates["OCR_MMPROJ"] = targetMmproj;
      results.push({
        slot: key,
        spawned: false,
        message: `SWAP_SCRIPT not configured — env.local updated; changes take effect on next stack restart`,
      });
      continue;
    }

    // ── Priority 2/3: SSH or local spawn ─────────────────────────────────────
    const args = [
      String(targetPort),
      targetGguf,
      targetMmproj ?? "",
      slotAliases,
      String(effectiveCtx),
      String(effectiveBatch),
      effectiveFlags,
    ];

    try {
      let child;
      if (sshSwapCmd) {
        const [sshCmd, ...sshArgs] = sshSwapCmd.split(/\s+/);
        child = spawn(sshCmd, [...sshArgs, ...args], { detached: true, stdio: "ignore" });
      } else {
        child = spawn("bash", [swapScript!, ...args], {
          detached: true,
          stdio:    "ignore",
          env:      { ...process.env },
        });
      }
      child.unref();

      slotState[key] = targetGguf;
      envUpdates[envKey] = targetGguf;
      Object.assign(envUpdates, extraEnvKeys);
      if (targetMmproj) envUpdates["OCR_MMPROJ"] = targetMmproj;

      console.log(`🔄  applyModelConfig: ${key}→:${targetPort}  ${label}  ctx=${effectiveCtx}  temp=${temp ?? "default"}  pid=${child.pid}`);
      results.push({
        slot:    key,
        spawned: true,
        message: `Swapping ${key} → ${label} (port ${targetPort}). Poll /api/custom/model-status for readiness.`,
      });
    } catch (err) {
      console.error(`❌  applyModelConfig spawn failed for ${key}:`, err);
      results.push({ slot: key, spawned: false, message: `Spawn failed: ${String(err)}` });
    }
  }

  // Persist all changed model vars to env.local in one write
  if (Object.keys(envUpdates).length > 0) {
    writeEnvLocal(envUpdates).catch((e) =>
      console.warn("⚠️  writeEnvLocal failed (non-fatal):", String(e)));
  }

  return results;
}

export const createApiRoutes = (app: Elysia, weaviateService: WeaviateService) => {

  // GET /api/custom/mode-status
  app.get("/api/custom/mode-status", () => {
    // Check whether any cloud API key env var is populated.
    const cloudKeyEnvVars = [
      "GOOGLE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
      "OPENROUTER_API_KEY", "GROQ_API_KEY", "AZURE_API_KEY",
    ];
    const hasCloudApiKeys = cloudKeyEnvVars.some((k) => {
      const val = process.env[k];
      return typeof val === "string" && val.trim().length > 5;
    });

    // Offline label follows the configured offline target, so the sidebar never
    // claims a GPU stack when inference actually goes to the Arcanode gateway.
    const offlineOnArcanode = isArcanodeProvider(effectiveLocalProvider());
    const offlineLabel = offlineOnArcanode
      ? `🖥️ Offline — Qwen 3.8 27B (Arcanode · llama.cpp on c01)`
      : "🖥️ Offline — Qwen 3.5 Flash + Qwen 3.5 Pro (local GPU)";

    return {
      mode: processingMode,
      label:
        processingMode === "cloud"
          ? "☁️ Online — Gemini 2.0 Flash + Gemini 2.5 Pro"
          : offlineLabel,
      isOffline: processingMode === "local",
      has_cloud_api_keys: hasCloudApiKeys,
      cloud: {
        base_model:      "gemini-2.0-flash-001",
        complex_model:   "gemini-2.5-pro",
        embedding_model: "gemini-embedding-001",
        provider:        "gemini",
        requires_key:    "GOOGLE_API_KEY",
        api_endpoint:    "generativelanguage.googleapis.com",
      },
      local: offlineOnArcanode
        ? {
            base_model:      ARCANODE_LOCAL_MODEL,
            complex_model:   ARCANODE_LOCAL_MODEL,
            embedding_model: "EmbeddingService (sentence-transformers/all-mpnet-base-v2)",
            provider:        ARCANODE_LOCAL_PROVIDER,
            router_url:      arcanodeBase(),
            requires_key:    "ARCANODE_API_KEY",
            gpu_required:    null,
            vram_agent_mode: null,
            vram_ocr_mode:   null,
          }
        : {
            base_model:      "gemini-1.5-flash",
            complex_model:   "gemini-1.5-pro",
            embedding_model: "EmbeddingService (sentence-transformers/all-mpnet-base-v2)",
            provider:        "local",
            router_url:      "http://localhost:8090/v1",
            requires_key:    null,
            gpu_required:    "RTX 3090 / 24GB VRAM",
            vram_ocr_mode:   "~16 GB (AI stack paused)",
            vram_agent_mode: "~18 GB",
          },
    };
  });

  // POST /api/custom/toggle-mode
  app.post("/api/custom/toggle-mode", ({ body, set }: any) => {
    const { mode } = body as { mode?: ProcessingMode };

    if (!mode || !["cloud", "local"].includes(mode)) {
      set.status = 400;
      return { success: false, error: 'Invalid mode. Use "cloud" or "local".' };
    }

    const previous = processingMode;
    processingMode = mode;

    console.log(`\n🔄 Processing mode changed: ${previous} → ${processingMode}`);

    return {
      success: true,
      mode: processingMode,
      label:
        processingMode === "cloud"
          ? "☁️ Online — Gemini 2.0 Flash + Gemini 2.5 Pro"
          : isArcanodeProvider(effectiveLocalProvider())
            ? "🖥️ Offline — Qwen 3.8 27B (Arcanode · llama.cpp on c01)"
            : "🖥️ Offline — Qwen 3.5 Flash + Qwen 3.5 Pro (local GPU)",
    };
  });

  // GET /api/custom/stack-mode — current GPU stack state + control-plane config status
  app.get("/api/custom/stack-mode", () => {
    const agentsScript     = process.env.AGENTS_SCRIPT;
    const sshAgentsCmd     = process.env.SSH_AGENTS_CMD;
    const swapScript       = process.env.SWAP_SCRIPT;
    const sshSwapCmd       = process.env.SSH_SWAP_CMD;
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");

    // Warn when both are set — SSH takes precedence, AGENTS_SCRIPT is silently ignored
    if (agentsScript && sshAgentsCmd) {
      console.warn("⚠️  Both AGENTS_SCRIPT and SSH_AGENTS_CMD are set. SSH_AGENTS_CMD takes priority — AGENTS_SCRIPT is ignored.");
    }

    return {
      stack_mode: stackMode,
      label: {
        conversation:    "💬 Conversation — Flash:8082 + Brain:8081",
        ingestion:       "📥 Ingestion — Flash:8082 + OCR-VL:8083 (Brain skipped)",
        "ingestion-full":"📥 Ingestion Full — Flash:8082 + Brain:8081 + OCR-VL:8083",
        "ocr-solo":      "📄 OCR-Solo — OCR-VL:8083 only",
        flash:           "⚡ Flash-only — Flash:8082",
        big_brain:       "🧠 Big Brain — Qwen3-VL-32B solo (all aliases, 128k, vision+thinking)",
      }[stackMode] ?? stackMode,
      big_brain_active: stackMode === "big_brain",
      // ── Control-plane configuration status ───────────────────────────────
      scripts_configured:        !!(agentsScript || sshAgentsCmd || agentsRouterCtrl),
      ssh_mode:                  !!(sshAgentsCmd),
      swap_configured:           !!(swapScript || sshSwapCmd || agentsRouterCtrl),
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
  app.post("/api/custom/stack-mode", async ({ body, set }: any) => {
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
    } = body as {
      mode?: StackMode;
      base_model?: string;
      complex_model?: string;
      ocr_model?: string;
      flash_temperature?: number;
      brain_temperature?: number;
      ocr_temperature?: number;
      flash_ctx?: number;
      brain_ctx?: number;
      ocr_ctx?: number;
      force?: boolean;
    };

    if (!mode || !["conversation", "ingestion", "ingestion-full", "ocr-solo", "big_brain", "flash"].includes(mode)) {
      set.status = 400;
      return { success: false, error: 'mode must be "conversation" | "ingestion" | "ingestion-full" | "ocr-solo" | "big_brain" | "flash"' };
    }

    // ── Ingestion lock — block stack restarts while ingestion is running ──
    if (ingestionActive) {
      set.status = 409;
      return { success: false, error: "Ingestion is in progress — cannot restart stack until it completes." };
    }

    // ── Skip-if-same-mode (no overrides → no restart needed) ──────────────
    // `force: true` bypasses the skip — needed when the UI detects slots are
    // "Not running" but the backend already thinks it's in the requested mode
    // (e.g. initial page load where stackMode defaulted to "conversation").
    if (!force && mode === stackMode && !base_model && !complex_model && !ocr_model) {
      return {
        success: true,
        stack_mode: stackMode,
        spawned: false,
        message: `Already in ${mode} mode — no restart needed.`,
      };
    }

    // ── Resolve optional model alias overrides → GGUF filenames ──────────
    const flashSpec  = base_model    ? resolveSwapModel(base_model)    : null;
    const brainSpec  = complex_model ? resolveSwapModel(complex_model) : null;
    const ocrSpec    = ocr_model     ? resolveSwapModel(ocr_model)     : null;

    const modelEnvOverrides: Record<string, string> = {};
    if (flashSpec?.gguf)   modelEnvOverrides["FLASH_MODEL"] = flashSpec.gguf;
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
    if (ocrSpec?.gguf)     modelEnvOverrides["OCR_MODEL"]   = ocrSpec.gguf;
    if (ocrSpec?.mmproj)   modelEnvOverrides["OCR_MMPROJ"]  = ocrSpec.mmproj;
    // Inference tuning — temperature and context window
    if (flash_temperature !== undefined) modelEnvOverrides["FLASH_TEMP"] = String(flash_temperature);
    if (brain_temperature !== undefined) modelEnvOverrides["BRAIN_TEMP"] = String(brain_temperature);
    if (ocr_temperature   !== undefined) modelEnvOverrides["OCR_TEMP"]   = String(ocr_temperature);
    if (flash_ctx         !== undefined) modelEnvOverrides["FLASH_CTX"]  = String(flash_ctx);
    if (brain_ctx         !== undefined) modelEnvOverrides["BRAIN_CTX"]  = String(brain_ctx);
    if (ocr_ctx           !== undefined) modelEnvOverrides["OCR_CTX"]    = String(ocr_ctx);

    if (Object.keys(modelEnvOverrides).length > 0) {
      console.log("📦  Model overrides for stack restart:", modelEnvOverrides);
    }

    const agentsScript     = process.env.AGENTS_SCRIPT;   // e.g. /workspace/enviria/local-ai/start_agents.sh
    const sshAgentsCmd     = process.env.SSH_AGENTS_CMD;  // e.g. ssh c01-ts /workspace/enviria/local-ai/start_agents.sh
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");

    // Warn loudly — both set is a misconfiguration (SSH takes precedence, local is ignored)
    if (agentsScript && sshAgentsCmd) {
      console.warn("⚠️  POST /api/custom/stack-mode: Both AGENTS_SCRIPT and SSH_AGENTS_CMD are set. SSH_AGENTS_CMD is used; AGENTS_SCRIPT is ignored.");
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
          const ctrlBody = await ctrlRes.json() as Record<string, unknown>;
          stackMode = mode;
          const modelWarnings = Array.isArray(ctrlBody.model_warnings) ? ctrlBody.model_warnings as string[] : [];
          if (modelWarnings.length > 0) {
            console.warn(`⚠️  Stack restart model warnings for mode=${mode}:`, modelWarnings);
          }
          return {
            success: true, stack_mode: stackMode, spawned: !!(ctrlBody.spawned),
            scripts_configured: true, ssh_mode: false,
            message: String(ctrlBody.message ?? `Stack restart via router control API`),
            model_warnings: modelWarnings,
          };
        }
        console.error(`⚠️  Router control API returned ${ctrlRes.status} — falling through to SSH/script`);
      } catch (e) {
        console.error("⚠️  Router control API unreachable — falling through to SSH/script:", String(e));
      }
      // If router control was the only option (Docker deploy — no SSH/script fallback),
      // don't silently succeed. Return a clear error so the frontend can guide the user.
      if (!agentsScript && !sshAgentsCmd) {
        stackMode = mode;
        return {
          success: false,
          stack_mode: stackMode,
          spawned: false,
          scripts_configured: true,
          router_control_configured: true,
          error: "Router control API unreachable — is temp_router.py running? Start it with: cd /workspace/enviria/local-ai && python3 temp_router.py",
        };
      }
    }

    if (!agentsScript && !sshAgentsCmd) {
      stackMode = mode;
      return {
        success: true,
        stack_mode: stackMode,
        spawned: false,
        scripts_configured: false,
        message: "State updated in memory only. Set SSH_AGENTS_CMD (remote GPU) or AGENTS_SCRIPT (local GPU) in backend/.env to enable automatic stack restart.",
      };
    }

    try {
      let child;
      const spawnEnv = { ...process.env, ...modelEnvOverrides };
      if (sshAgentsCmd) {
        // SSH mode: "ssh <host> <script_path>"
        // model overrides must be injected as inline env-var assignments before the script,
        // because SSH runs a remote shell command — we can't pass env via spawn's env option.
        // Result: ssh <host> "FLASH_MODEL=xxx BRAIN_MODEL=yyy /path/start_agents.sh <mode>"
        const parts = sshAgentsCmd.trim().split(/\s+/);
        const sshBin  = parts[0];              // "ssh"
        const sshHost = parts[1];              // "c01-ts"  (or "-p 2222 host", etc.)
        const remoteScriptArgs = parts.slice(2); // ["/workspace/enviria/local-ai/start_agents.sh", ...]

        const envStr = Object.entries(modelEnvOverrides)
          .map(([k, v]) => `${k}=${v}`)        // values are GGUF filenames — safe without quoting
          .join(" ");

        // Build the full remote command string that the remote shell will execute
        const remoteScript = remoteScriptArgs.join(" ");
        const remoteCmd = envStr
          ? `${envStr} ${remoteScript} ${mode}`
          : `${remoteScript} ${mode}`;

        // SSH interprets each arg after the host as part of the remote command joined by spaces.
        // Passing a single string as the last arg causes SSH to run it verbatim in a remote shell.
        child = spawn(sshBin, [sshHost, remoteCmd], { detached: true, stdio: "ignore" });
        console.log(`🔄 Stack restart via SSH: ${sshBin} ${sshHost} "${remoteCmd}"  pid=${child.pid}`);
      } else {
        child = spawn("bash", [agentsScript!, mode], {
          detached: true,
          stdio:    "ignore",
          env:      spawnEnv,
        });
        console.log(`🔄 Stack restart spawned: ${agentsScript} ${mode}  pid=${child.pid}`);
      }

      // Catch async spawn errors (ENOENT, EACCES, etc.) — log but don't block.
      // The response is already sent, but we log so ops can diagnose.
      child.on("error", (err: Error) => {
        console.error(`❌ Stack restart spawn error (pid=${child.pid}):`, err.message);
      });

      child.unref();
      stackMode = mode;
      return {
        success:     true,
        stack_mode:  stackMode,
        spawned:     true,
        scripts_configured: true,
        ssh_mode:    !!sshAgentsCmd,
        message:     `Stack restarting in ${mode} mode — takes 30–90 s. Poll /api/custom/model-status to track slot readiness.`,
      };
    } catch (err) {
      console.error("❌ Failed to spawn stack restart:", err);
      set.status = 500;
      return { success: false, spawn_error: String(err), error: String(err) };
    }
  });

  // GET /api/custom/model-status
  // Probes local inference via temp_router /v1/models (works over SSH tunnel).
  // Cloud mode: returns configured model names immediately (always "ready").
  // Arcanode offline target (?provider=arcanode-local, or LOCAL_BASE_PROVIDER
  // set to it): probes the gateway instead — no GPU slots are involved.
  app.get("/api/custom/model-status", async ({ query }: any) => {
    const agentsScript     = process.env.AGENTS_SCRIPT;
    const sshAgentsCmd     = process.env.SSH_AGENTS_CMD;
    const swapScript       = process.env.SWAP_SCRIPT;
    const sshSwapCmd       = process.env.SSH_SWAP_CMD;
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");
    const scriptsConfigured = !!(agentsScript || sshAgentsCmd || agentsRouterCtrl);
    const swapConfigured    = !!(swapScript   || sshSwapCmd   || agentsRouterCtrl);

    if (processingMode === "cloud") {
      return {
        mode: "cloud",
        ready: true,
        scripts_configured: scriptsConfigured,
        swap_configured:    swapConfigured,
        slots: {
          base:       { ready: true, model: process.env.CLOUD_BASE_MODEL    ?? "gemini-2.0-flash-001", provider: "gemini" },
          complex:    { ready: true, model: process.env.CLOUD_COMPLEX_MODEL ?? "gemini-2.5-pro",       provider: "gemini" },
          embedding:  { ready: true, model: process.env.CLOUD_EMBED_MODEL   ?? "gemini-embedding-001", provider: "gemini" },
          extraction: { ready: true, model: process.env.CLOUD_OCR_MODEL ?? process.env.CLOUD_COMPLEX_MODEL ?? "gemini-2.5-pro", provider: "gemini" },
        },
      };
    }

    const provider = effectiveLocalProvider(query?.provider as string | undefined);
    if (isArcanodeProvider(provider)) {
      return arcanodeStatus(provider);
    }

    // Local mode — probe via router /v1/models endpoint.
    // We intentionally use the router (8090) rather than individual slots (8081/8082/8083)
    // because only 8090 is forwarded when developing with an SSH tunnel.
    const localBase = (process.env.LOCAL_MODEL_API_BASE ?? "http://127.0.0.1:8090/v1")
      .replace(/\/+$/, "").replace(/\/chat\/completions$/, "");

    const loadedAliases: string[] = [];
    let routerReady = false;
    let routerError: string | null = null;
    try {
      const r = await fetch(`${localBase}/models`, {
        headers: inferenceAuthHeaders(),
        signal: AbortSignal.timeout(2000),
      });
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
      const isDockerDeploy = !!(agentsRouterCtrl) ||
        (process.env.LOCAL_MODEL_API_BASE ?? "").includes("host.docker.internal");
      routerError = msg.includes("ECONNREFUSED") || msg.includes("connect")
        ? isDockerDeploy
          ? `Router unreachable — is start_agents.sh running on the host? (port 8090 not responding via host.docker.internal)`
          : `Router unreachable — is the SSH tunnel open? (ssh -N -L 8090:localhost:8090 c01-ts)`
        : `Router probe failed: ${msg}`;
    }

    const isBigBrain = stackMode === "big_brain";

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
          const state = await stateRes.json() as Record<string, { ready: boolean; models: string[] }>;
          for (const [slotKey, info] of Object.entries(state)) {
            if (info.ready && info.models.length > 0) {
              // The first model ID from llama-server /v1/models is the --alias value
              // which maps to a GGUF via MODEL_SWAP_CATALOG
              const spec = resolveSwapModel(info.models[0]);
              if (spec) {
                slotState[slotKey as "flash" | "brain" | "ocr"] = spec.gguf;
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
    const flashReady = routerReady && loadedAliases.some(a => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8082 && !a.includes("big"));
    const brainReady = routerReady && loadedAliases.some(a => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8081 || a.includes("big"));
    // In big_brain mode, OCR is not a separate slot — the brain model handles all modalities.
    // Probing port 8083 in big_brain mode would always return false (not running) and show
    // "Not running" in the UI, confusing users. Use brainReady instead.
    const ocrReady   = isBigBrain
      ? brainReady
      : routerReady && loadedAliases.some(a => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8083);

    // Resolve which alias is actually loaded on each slot using LOCAL_ROUTER_PORTS.
    // This ensures "model" in the response reflects the real GGUF, not a hardcoded default.
    const flashAlias = loadedAliases.find(a => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8082 && !a.includes("big"));
    const brainAlias = loadedAliases.find(a => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8081 && !a.includes("big"));
    const ocrAlias   = loadedAliases.find(a => (LOCAL_ROUTER_PORTS[a] ?? 0) === 8083);

    const flashModelName = flashReady
      ? getDisplayNameForGguf(slotState.flash, flashAlias)
      : "Not running";
    const brainModelName = isBigBrain
      ? getDisplayNameForGguf(slotState.brain, brainAlias ?? "gemini-big-brain")
      : brainReady
        ? getDisplayNameForGguf(slotState.brain, brainAlias)
        : "Not running";
    const ocrModelName = ocrReady
      ? getDisplayNameForGguf(slotState.ocr, ocrAlias)
      : "Not running";

    return {
      mode: "local",
      stack_mode: stackMode,
      ready: routerReady && (isBigBrain ? brainReady : flashReady),
      // ── Control-plane status ────────────────────────────────────────────
      scripts_configured: scriptsConfigured,
      swap_configured:    swapConfigured,
      router_control_configured: !!agentsRouterCtrl,
      router_url:         localBase,
      router_reachable:   routerReady,
      router_error:       routerError ?? undefined,
      slots: {
        router: { ready: routerReady, port: 8090 },
        flash:  { ready: flashReady,  port: 8082, model: flashModelName, alias: flashAlias ?? "gemini-1.5-flash"       },
        brain:  { ready: brainReady,  port: 8081, model: brainModelName, alias: isBigBrain ? "gemini-big-brain" : (brainAlias ?? "gemini-2.5-pro") },
        ocr:    { ready: ocrReady,    port: 8083, model: ocrModelName,   alias: ocrAlias   ?? "gemini-1.5-pro-vision"  },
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
  app.get("/api/custom/agent-health", async ({ query }: any) => {
    const agentsScript     = process.env.AGENTS_SCRIPT;
    const sshAgentsCmd     = process.env.SSH_AGENTS_CMD;
    const swapScript       = process.env.SWAP_SCRIPT;
    const sshSwapCmd       = process.env.SSH_SWAP_CMD;
    const agentsRouterCtrl = process.env.AGENTS_ROUTER_CONTROL_URL?.replace(/\/+$/, "");

    // Arcanode offline target — the GPU control plane is not involved, so the
    // SSH-tunnel / start_agents.sh hints below would be actively misleading.
    if (isArcanodeProvider(effectiveLocalProvider(query?.provider as string | undefined))) {
      const status = await arcanodeStatus(ARCANODE_LOCAL_PROVIDER);
      const hints: string[] = [];
      if (!status.key_configured) hints.push("Set ARCANODE_API_KEY (or LOCAL_API_KEY / MODEL_API_KEY) in backend/.env");
      if (!status.gateway_reachable) hints.push(`Gateway unreachable at ${status.api_base} — ${status.gateway_error ?? "unknown error"}`);
      if (status.gateway_reachable && status.available_models.length === 0) {
        hints.push(`Gateway is up but none of ${status.models.join(", ")} is listed — is the llama.cpp upstream on c01 running?`);
      }
      return {
        ok: status.ready,
        target: "arcanode",
        processing_mode: processingMode,
        provider: ARCANODE_LOCAL_PROVIDER,
        api_base: status.api_base,
        gateway_reachable: status.gateway_reachable,
        gateway_error: status.gateway_error,
        model: status.model,
        available_models: status.available_models,
        key_configured: status.key_configured,
        hints,
      };
    }

    const localBase        = (process.env.LOCAL_MODEL_API_BASE ?? "http://127.0.0.1:8090/v1")
      .replace(/\/+$/, "").replace(/\/chat\/completions$/, "");

    const sshMode           = !!(sshAgentsCmd);
    const scriptsConfigured = !!(agentsScript || sshAgentsCmd || agentsRouterCtrl);
    const swapConfigured    = !!(swapScript   || sshSwapCmd   || agentsRouterCtrl);

    // 1. Test router reachability (2-second timeout)
    let routerReachable = false;
    let routerError: string | null = null;
    try {
      const r = await fetch(`${localBase}/models`, {
        headers: inferenceAuthHeaders(),
        signal: AbortSignal.timeout(2000),
      });
      routerReachable = r.ok;
      if (!r.ok) routerError = `HTTP ${r.status}`;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const isDockerDeploy = !!(agentsRouterCtrl) ||
        (process.env.LOCAL_MODEL_API_BASE ?? "").includes("host.docker.internal");
      routerError = msg.includes("ECONNREFUSED") || msg.includes("connect")
        ? isDockerDeploy
          ? `Router unreachable — is start_agents.sh running on the host? (port 8090 not responding via host.docker.internal)`
          : `Connection refused — open the SSH tunnel: ssh -N -L 8090:localhost:8090 c01-ts`
        : `Probe failed: ${msg}`;
    }

    // 2. Test SSH connectivity (fire-and-forget echo test, 3-second timeout)
    let sshReachable: boolean | null = null;
    let sshError: string | null = null;
    if (sshAgentsCmd) {
      const parts  = sshAgentsCmd.trim().split(/\s+/);
      const sshBin  = parts[0];   // "ssh"
      const sshHost = parts[1];   // "c01-ts"
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          sshReachable = false;
          sshError = "SSH test timed out after 3 s — check c01-ts in ~/.ssh/config";
          child.kill();
          resolve();
        }, 3000);
        const child = spawn(sshBin, ["-o", "ConnectTimeout=3", "-o", "BatchMode=yes", sshHost, "echo ok"], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const out: string[] = [];
        child.stdout?.on("data", (d: Buffer) => out.push(d.toString()));
        child.on("close", (code: number | null) => {
          clearTimeout(timer);
          if (code === 0 && out.join("").includes("ok")) {
            sshReachable = true;
          } else {
            sshReachable = false;
            sshError = `SSH test exited with code ${code}`;
          }
          resolve();
        });
        child.on("error", (err: Error) => {
          clearTimeout(timer);
          sshReachable = false;
          sshError = `SSH spawn error: ${err.message}`;
          resolve();
        });
      });
    }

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
      hints.push("Set AGENTS_ROUTER_CONTROL_URL (Docker), SSH_AGENTS_CMD (remote GPU), or AGENTS_SCRIPT (local) in backend/.env");
    }
    if (!swapConfigured) {
      hints.push("Set AGENTS_ROUTER_CONTROL_URL, SSH_SWAP_CMD, or SWAP_SCRIPT in backend/.env to enable hot-swap");
    }
    if (sshMode && sshReachable === false) {
      hints.push(`SSH unreachable: ${sshError ?? "unknown error"}`);
    }
    if (agentsRouterCtrl && routerCtrlReachable === false) {
      hints.push(`Router control API unreachable: ${routerCtrlError ?? "unknown error"} — is temp_router.py running on the host?`);
    }
    if (!routerReachable) {
      const isDockerDeploy = !!(agentsRouterCtrl) ||
        (process.env.LOCAL_MODEL_API_BASE ?? "").includes("host.docker.internal");
      hints.push(routerError ?? (isDockerDeploy
        ? "Router not reachable — run start_agents.sh on the host (port 8090 must be listening)"
        : "Router not reachable — check LOCAL_MODEL_API_BASE and SSH tunnel"));
    }
    if (agentsScript && sshAgentsCmd) {
      hints.push("⚠️  Both AGENTS_SCRIPT and SSH_AGENTS_CMD are set — SSH_AGENTS_CMD wins, AGENTS_SCRIPT is ignored");
    }

    return {
      ok: scriptsConfigured && (sshMode ? sshReachable === true : true) && routerReachable,
      processing_mode:              processingMode,
      stack_mode:                   stackMode,
      scripts_configured:           scriptsConfigured,
      swap_configured:              swapConfigured,
      ssh_mode:                     sshMode,
      ssh_reachable:                sshReachable,
      ssh_error:                    sshError ?? undefined,
      ssh_host:                     sshAgentsCmd ? sshAgentsCmd.trim().split(/\s+/)[1] : null,
      router_url:                   localBase,
      router_reachable:             routerReachable,
      router_error:                 routerError ?? undefined,
      router_control_configured:    !!agentsRouterCtrl,
      router_control_url:           agentsRouterCtrl ?? null,
      router_control_reachable:     routerCtrlReachable,
      router_control_error:         routerCtrlError ?? undefined,
      hints,
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // ARCANODE GATEWAY — live inference check
  // ─────────────────────────────────────────────────────────────────────────

  // POST /api/custom/arcanode-test  { model?, api_base? }
  // Sends one tiny completion through the same resolution path a real chat uses
  // (resolveModelEndpoint) and reports which upstream actually answered.
  // This is how the Settings page proves a call reached llama.cpp on c01 rather
  // than silently falling back to a cloud model.
  app.post("/api/custom/arcanode-test", async ({ body, set }: any) => {
    const { model, api_base } = (body ?? {}) as { model?: string; api_base?: string };

    const ep = resolveModelEndpoint("base", {
      PROCESSING_MODE: "local",
      LOCAL_BASE_PROVIDER: ARCANODE_LOCAL_PROVIDER,
      LOCAL_BASE_MODEL: model || undefined,
      LOCAL_ARCANODE_API_BASE: api_base || undefined,
    });

    if (!ep.apiKey) {
      set.status = 400;
      return {
        success: false,
        requested_model: ep.model,
        endpoint: ep.url,
        error: "No gateway key configured — set ARCANODE_API_KEY (or LOCAL_API_KEY / MODEL_API_KEY) in backend/.env",
      };
    }

    const started = Date.now();
    try {
      const res = await fetch(ep.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ep.apiKey}` },
        body: JSON.stringify({
          model: ep.model,
          messages: [{ role: "user", content: "Reply with exactly: OK" }],
          max_tokens: 8,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      const text = await res.text();
      const latencyMs = Date.now() - started;

      if (!res.ok) {
        set.status = 502;
        return {
          success: false,
          requested_model: ep.model,
          endpoint: ep.url,
          status: res.status,
          latency_ms: latencyMs,
          error: text.slice(0, 300),
        };
      }

      const data = JSON.parse(text);
      const served = data?.model ?? null;
      return {
        success: true,
        requested_model: ep.model,
        served_model: served,
        // freellmapi echoes the upstream GGUF path for our own llama.cpp, which
        // is the only reliable proof the call stayed on c01.
        served_local: typeof served === "string" && served.includes(".gguf"),
        endpoint: ep.url,
        latency_ms: latencyMs,
        reply: data?.choices?.[0]?.message?.content?.trim()?.slice(0, 80) ?? "",
      };
    } catch (e: unknown) {
      set.status = 502;
      return {
        success: false,
        requested_model: ep.model,
        endpoint: ep.url,
        latency_ms: Date.now() - started,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  });

  // ─────────────────────────────────────────────────────────────────────────
  // MODEL CATALOG & HOT-SWAP
  // ─────────────────────────────────────────────────────────────────────────

  // GET /api/custom/model-catalog?slot=ocr|flash|brain
  // Returns all downloadable models for a slot, with download status hints.
  app.get("/api/custom/model-catalog", ({ query }: any) => {
    const slot = (query?.slot as SlotType) || undefined;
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
  app.post("/api/custom/swap-slot-model", ({ body, set }: any) => {
    const { model, ctx_size } = body as { model?: string; ctx_size?: number };
    if (!model) {
      set.status = 400;
      return { success: false, error: "model is required (key or alias)" };
    }

    const spec = resolveSwapModel(model);
    if (!spec) {
      set.status = 404;
      return {
        success: false,
        error: `Unknown model "${model}". Use GET /api/custom/model-catalog to see available models.`,
        available: Object.keys(MODEL_SWAP_CATALOG),
      };
    }

    // Validate and apply custom context size if provided
    const effectiveCtx = (ctx_size && ctx_size >= 2048 && ctx_size <= spec.modelMaxCtx)
      ? ctx_size
      : spec.ctxSize;

    const swapScript = process.env.SWAP_SCRIPT; // e.g. /workspace/enviria/local-ai/swap_slot.sh
    const sshSwapCmd = process.env.SSH_SWAP_CMD; // e.g. ssh gpu-host /workspace/enviria/local-ai/swap_slot.sh

    if (!swapScript && !sshSwapCmd) {
      // No swap script configured — just update the in-memory state.
      // The alias routing already works (temp_router routes to :port), but the
      // physical GGUF won't change until manual restart.
      console.log(`⚠️  swap-slot-model: No SWAP_SCRIPT/SSH_SWAP_CMD configured. Alias set to ${spec.alias} but physical GGUF unchanged.`);
      return {
        success: true,
        alias: spec.alias,
        slot: spec.slot,
        port: spec.port,
        spawned: false,
        message: `Alias updated to ${spec.alias}. Set SWAP_SCRIPT or SSH_SWAP_CMD env var to enable physical GGUF swap.`,
        spec: { label: spec.label, gguf: spec.gguf, mmproj: spec.mmproj, vram: spec.vram, runtime: spec.runtime, ctxSize: effectiveCtx, modelMaxCtx: spec.modelMaxCtx },
      };
    }

    // Build swap command arguments:
    //   swap_slot.sh <port> <gguf> [mmproj] [aliases] [ctx_size] [batch_size] [extra_flags]
    const allAliases = Object.values(MODEL_SWAP_CATALOG)
      .filter(s => s.slot === spec.slot)
      .map(s => s.alias)
      .join(" ");
    const args = [
      String(spec.port),
      spec.gguf,
      spec.mmproj ?? "",
      allAliases,
      String(effectiveCtx),
      String(spec.batchSize),
      spec.extraFlags,
    ];

    try {
      let child;
      if (sshSwapCmd) {
        // SSH mode: "ssh gpu-host /path/swap_slot.sh <args>"
        const [sshCmd, ...sshArgs] = sshSwapCmd.split(" ");
        child = spawn(sshCmd, [...sshArgs, ...args], { detached: true, stdio: "ignore" });
      } else {
        child = spawn("bash", [swapScript!, ...args], { detached: true, stdio: "ignore", env: { ...process.env } });
      }
      child.unref();

      console.log(`🔄  swap-slot-model: Swapping ${spec.slot} slot to ${spec.label} (port ${spec.port}, pid=${child.pid})`);

      return {
        success: true,
        alias: spec.alias,
        slot: spec.slot,
        port: spec.port,
        spawned: true,
        message: `Swapping ${spec.slot} slot → ${spec.label}. Takes 10–60s depending on model size. Poll /api/custom/model-status.`,
        spec: { label: spec.label, gguf: spec.gguf, mmproj: spec.mmproj, vram: spec.vram, runtime: spec.runtime },
      };
    } catch (err) {
      console.error("❌ Failed to spawn swap:", err);
      set.status = 500;
      return { success: false, error: String(err) };
    }
  });

  // POST /api/custom/plan-stack  { flash?, brain?, ocr?, flash_ctx?, brain_ctx?, ocr_ctx?, gpu_gb, safety_pct?, stack_mode? }
  // Pure computation — returns PlanResult (fits, perSlot, remediations). No spawning.
  // Called by the frontend ModelMemoryBar on every dropdown/ctx change (debounced).
  // When stack_mode is provided, slots not active in that mode are excluded from the plan.
  app.post("/api/custom/plan-stack", ({ body }: any) => {
    const {
      flash, brain, ocr,
      flash_ctx, brain_ctx, ocr_ctx,
      gpu_gb, safety_pct, stack_mode,
    } = body as {
      flash?: string; brain?: string; ocr?: string;
      flash_ctx?: number; brain_ctx?: number; ocr_ctx?: number;
      gpu_gb: number; safety_pct?: number; stack_mode?: string;
    };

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
    let useOcr   = ocr;

    if (stack_mode) {
      const mode = stack_mode.toLowerCase();
      if (mode === "conversation") {
        useOcr = undefined;                   // no OCR in conversation mode
      } else if (mode === "flash") {
        useBrain = undefined;                 // flash-only
        useOcr = undefined;
      } else if (mode === "ingestion") {
        useBrain = undefined;                 // no Brain in ingestion mode
      } else if (mode === "ocr-solo") {
        useFlash = undefined;                 // OCR only
        useBrain = undefined;
      } else if (mode === "big_brain") {
        useFlash = undefined;                 // Brain only (large model)
        useOcr = undefined;
      }
      // "ingestion-full" → all three slots → no filtering needed
    }

    const result = planStack({
      flash: useFlash ? { model: useFlash, ctx: flash_ctx } : undefined,
      brain: useBrain ? { model: useBrain, ctx: brain_ctx } : undefined,
      ocr:   useOcr   ? { model: useOcr,   ctx: ocr_ctx }   : undefined,
      gpuGb: gpu_gb || 24,
      safetyPct: safety_pct,
    });

    return { success: true, stack_mode: stack_mode || "all", ...result };
  });

  // POST /api/custom/apply-model-config  { flash?, brain?, ocr? }
  // Called automatically by the config-save hook (POST /user/config) and can also
  // be called directly from the frontend when a model dropdown changes in local mode.
  // Resolves aliases → GGUFs, skips unchanged slots, calls swap_slot.sh only for
  // slots that actually changed, and persists the new choices to env.local.
  app.post("/api/custom/apply-model-config", async ({ body, set }: any) => {
    if (processingMode !== "local") {
      set.status = 400;
      return { success: false, error: "apply-model-config is only meaningful in local mode" };
    }
    // Offline target on the Arcanode gateway — there is no GPU stack to swap.
    // The frontend hides the Apply button for this provider; this guard keeps
    // stale clients from triggering SSH/script restarts anyway.
    if (isArcanodeProvider(effectiveLocalProvider())) {
      return {
        success: true,
        spawned: false,
        swaps: [],
        message: "Offline target is the Arcanode gateway — no GPU slot swap needed.",
      };
    }
    const {
      flash, brain, ocr,
      flash_temperature, brain_temperature, ocr_temperature,
      flash_ctx, brain_ctx, ocr_ctx,
    } = body as {
      flash?: string; brain?: string; ocr?: string;
      flash_temperature?: number; brain_temperature?: number; ocr_temperature?: number;
      flash_ctx?: number; brain_ctx?: number; ocr_ctx?: number;
    };
    const swaps = await applyModelConfig({
      flash, brain, ocr,
      flashTemp: flash_temperature, brainTemp: brain_temperature, ocrTemp: ocr_temperature,
      flashCtx:  flash_ctx,         brainCtx:  brain_ctx,         ocrCtx:  ocr_ctx,
    });
    const anySpawned = swaps.some(s => s.spawned);
    return { success: true, spawned: anySpawned, swaps };
  });

  // DELETE /api/custom/delete/:collection_name
  // Mirrors remote/features/delete_collection.py
  app.delete("/api/custom/delete/:collection_name", async ({ params, set }: any) => {
    const { collection_name } = params;
    console.log(`\n🗑️  CUSTOM DELETE COLLECTION: ${collection_name}`);

    try {
      // 1. Delete the Analysis metadata object
      await weaviateService.deleteCollectionMetadata(collection_name).catch(() => null);

      // 2. Delete the Collection registry object so it doesn't re-appear
      await weaviateService.deleteCollectionRegistryEntry(collection_name).catch(() => null);

      // 3. Delete the actual Weaviate data class (all vectors/objects)
      await weaviateService.deleteWeaviateClass(collection_name).catch(() => null);

      console.log(`✅ Collection deleted: ${collection_name}`);
      // Return status:"success" to match the frontend check in deleteCollection.ts
      return { status: "success", message: `Collection "${collection_name}" deleted`, deleted: collection_name, error: "" };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error("❌ Error deleting collection:", msg);
      set.status = 500;
      return { status: "error", message: msg, error: msg };
    }
  });

  // POST /api/default_config
  // Returns system defaults merged with any request body overrides.
  // Mirrors the config shape expected by the frontend importer.
  app.post("/api/default_config", ({ body }: any) => {
    const overrides = (body as Record<string, unknown>) ?? {};

    const defaults = {
      processing_mode: processingMode,
      cloud: {
        model: "gemini-2.0-flash-001",
        embedding_model: "gemini-embedding-001",
        generative_model: "gemini-1.5-flash-latest",
        api_endpoint: "generativelanguage.googleapis.com",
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

  return app;
};

export default createApiRoutes;

