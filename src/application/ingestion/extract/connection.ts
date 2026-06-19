/**
 * Transport plumbing shared by the local and cloud extractors: the optional
 * GenAI loader, settings-aware endpoint URLs, the slot health probe, the
 * "router is down" classifier and the two small helpers (sleep, csvToText).
 *
 * Nothing here builds a prompt or parses a record, so a test of the pure stages
 * never loads this module.
 */
import type { GoogleGenAI } from "@google/genai";
import { LOCAL_ROUTER_PORTS, LOCAL_CONFIG } from "../../../domain/inference/model-registry";

/**
 * Structural alias for the dynamically-imported @google/genai client.
 * The package is an optional (cloud-mode) dependency loaded via dynamic import
 * inside try/catch, so we reference its constructor type instead of importing
 * the value statically.
 */
export type GenAIConstructor = typeof GoogleGenAI;

/**
 * Loads the optional cloud client, or null when the package is not installed.
 * Cloud mode is the only consumer, so a missing package must degrade to "no
 * cloud extraction" rather than crash the process at import time.
 */
export async function loadGenAI(): Promise<GenAIConstructor | null> {
  try {
    const mod = await import("@google/genai");
    return mod.GoogleGenAI;
  } catch {
    return null;
  }
}

/**
 * Headers for a call to the local endpoint (router or a slot port).
 *
 * llama.cpp is started with --api-key and answers 401 to anything else; the legacy
 * temp_router ignored auth, which is why these fetches used to send no credentials.
 * Resolution order matches resolveModelEndpoint: tenant key → env → dummy fallback.
 */
export function localAuthHeaders(settings?: Record<string, unknown>): Record<string, string> {
  const keys = (settings?.API_KEYS as Record<string, string>) || {};
  const key = keys.local_api_key || (settings?.LOCAL_API_KEY as string) || LOCAL_CONFIG.API_KEY;
  return { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
}

// ─── Settings-aware URL helpers ───────────────────────────────────────────────
// NEVER use LOCAL_ROUTER_BASE_URL / LOCAL_VISION_URL directly inside
// extractLocal or extractLocalPdfTextFallback — those constants hardcode
// "http://localhost:8090/..." which breaks in Docker where the inference host
// is host.docker.internal.  Always call getRouterUrl(settings) instead.

/** Returns the v1 base (no trailing slash, no /chat/completions). */
export function localRouterBase(settings?: Record<string, unknown>): string {
  const raw = (
    (settings?.LOCAL_MODEL_API_BASE as string) ||
    process.env.LOCAL_MODEL_API_BASE ||
    "http://localhost:8090/v1"
  )
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/, "");
  return raw.endsWith("/v1") ? raw : `${raw}/v1`;
}

/** Text / extraction router URL — reads from tenant settings first. */
export function getRouterUrl(settings?: Record<string, unknown>): string {
  return `${localRouterBase(settings)}/chat/completions`;
}

/**
 * OCR / vision model URL.
 *
 * Port is resolved from LOCAL_ROUTER_PORTS — the single source of truth for
 * model-alias → slot-port mapping. This covers ALL model families uniformly:
 *
 *   Qwen3-VL (default OCR)  → 8083 ("gemini-1.5-pro-vision", "gemini-vl-*")
 *   Gemma 4 OCR variants    → 8083 ("gemma-4-e2b", "gemma-4-e4b", etc.)
 *   Gemma 4 Flash variant   → 8082 ("gemma-4-e2b-flash")  ← text-only, never sent here
 *   Gemma 4 Brain variant   → 8081 ("gemma-4-e4b-brain")  ← text-only, never sent here
 *   DeepSeek-OCR-2          → 8083 ("gemini-ocr-2")
 *   Big Brain               → caller passes routerUrl instead of calling getVisionUrl
 *
 * Falls back to 8083 for unrecognized aliases (safe default: OCR slot).
 */
export function getVisionUrl(settings?: Record<string, unknown>, visionModel?: string): string {
  const base = localRouterBase(settings); // e.g. "http://host.docker.internal:8090/v1"

  // LOCAL_ROUTER_PORTS is the canonical alias→port registry.
  // Every alias a model is started with maps to exactly one port.
  // No special-casing per model family — Gemma 4, Qwen3-VL, DeepSeek all follow the same rule.
  let port = 8083;
  if (visionModel) {
    const catalogPort = LOCAL_ROUTER_PORTS[visionModel];
    if (catalogPort !== undefined) {
      port = catalogPort;
    }
  }

  try {
    const u = new URL(base);
    u.port = String(port);
    return `${u.origin}/v1/chat/completions`;
  } catch {
    // URL ctor unavailable — string-replace the port
    return (
      base.replace(/(https?:\/\/[^/:]+)(:\d+)?(\/v1)?$/, `$1:${port}/v1`) + "/chat/completions"
    );
  }
}

// ─────────────────────────────────────────────────
// SLOT HEALTH CHECK
// Probes a local inference server port before routing requests.
// Used to avoid silent failures when ResourcePlanner has unloaded a slot.
// ─────────────────────────────────────────────────

/**
 * Check if a local inference server slot is healthy.
 * @param port - The port to check (e.g. 8083 for OCR)
 * @param settings - Optional settings for host override (Docker)
 * @param timeoutMs - Timeout in ms (default 2000)
 * @returns true if the server responds 200 to /health
 */
export async function checkSlotHealth(
  port: number,
  settings?: Record<string, unknown>,
  timeoutMs = 2000,
): Promise<boolean> {
  // Primary: ask the router (port 8090) about slot health via /health.
  // The router runs on the same host as llama-server and probes localhost:{port}.
  // In Docker deploys, llama-server may be bound to 127.0.0.1 (not 0.0.0.0),
  // so direct probing from the container fails — but the router is always reachable
  // via host.docker.internal:8090 and can check localhost ports from the host side.
  try {
    const base = localRouterBase(settings); // e.g. "http://host.docker.internal:8090/v1"
    const u = new URL(base);
    u.port = "8090";
    u.pathname = "/health";
    const res = await fetch(u.toString(), { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      const data = (await res.json()) as Record<string, unknown>;
      const portKey =
        port === 8081
          ? "brain_8081"
          : port === 8082
            ? "flash_8082"
            : port === 8083
              ? "ocr_8083"
              : null;
      if (portKey && typeof data[portKey] === "boolean") {
        return data[portKey] as boolean;
      }
    }
  } catch {
    // Router health check failed — fall through to direct probe
  }

  // Fallback: probe the port directly (works when backend runs on the same host as llama-server)
  try {
    const base = localRouterBase(settings);
    const u = new URL(base);
    u.port = String(port);
    u.pathname = "/health";
    const res = await fetch(u.toString(), { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────
// RATE LIMIT HELPER — mirrors time.sleep(1) in importer.py
// ─────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─────────────────────────────────────────────────
// CSV HELPER — convert CSV text to a readable prose block for the LLM
// ─────────────────────────────────────────────────

export function csvToText(csvText: string, filename: string): string {
  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length === 0) return csvText;
  const header = lines[0];
  const dataLines = lines.slice(1).filter((l) => l.trim().length > 0);
  return (
    `File: ${filename}\nColumns: ${header}\n\n` +
    dataLines.map((row, i) => `Row ${i + 1}: ${row}`).join("\n")
  );
}

// ─────────────────────────────────────────────────
// ROUTER UNREACHABLE CLASSIFICATION
// ─────────────────────────────────────────────────

/**
 * Thrown when the local LLM router / vision model is not reachable at all
 * (ECONNREFUSED / "Unable to connect"). Distinct from a transient HTTP error.
 * The WS handler catches this to immediately abort the ingestion loop and
 * send a clear error message to the frontend instead of silently producing
 * 0 records.
 *
 * `detail` is the technical reason (slot names, ports, model names); it is
 * classified into one user-facing sentence here, so callers below never build
 * prose themselves. The endpoint URL is deliberately NOT part of this error:
 * the message is rendered in the UI, and an internal port would be noise.
 */
export interface RouterConnectionFailure {
  detail?: string;
  stackMode?: string;
}

export class RouterConnectionError extends Error {
  constructor({ detail, stackMode }: RouterConnectionFailure = {}) {
    let msg: string;
    if (detail) {
      // Map technical error details to user-friendly messages
      if (detail.includes("Big Brain") || (stackMode === "big_brain" && detail.includes("Brain"))) {
        msg =
          "🧠 Big Brain model is not ready yet. Please wait for it to finish loading (this can take 1–2 minutes) then try again.";
      } else if (detail.includes("OCR Vision") || detail.includes("8083")) {
        msg =
          "📄 The image reader (OCR) is not running. Switch to Ingestion mode in the stack slider to process images and PDFs.";
      } else if (detail.includes("Flash") || detail.includes("8082")) {
        if (stackMode === "big_brain") {
          msg =
            "🧠 Big Brain model is not ready yet. Please wait for it to finish loading then try again.";
        } else if (stackMode === "conversation" || stackMode === "ingestion-full") {
          // In conversation mode Flash+Brain run together. If Flash is down but Brain is up,
          // we already fell back; reaching here means BOTH are down.
          msg =
            "⚡ The AI models are not running. Check GPU Stack Status in Settings — make sure Flash and Brain slots are ready, then try again.";
        } else {
          // ingestion mode: Flash + OCR
          msg =
            "⚡ Flash model is not running. Switch to Ingestion mode in the stack slider, wait for the stack to load, then try again.";
        }
      } else {
        msg = `AI model not reachable — ${detail}`;
      }
    } else {
      msg =
        stackMode === "big_brain"
          ? "🧠 Big Brain model is not running. Switch to Big Brain mode and wait for it to finish loading (1–2 minutes)."
          : "The local AI stack is not running. Check the GPU Stack Status in Settings and wait for all required slots to show Ready.";
    }
    super(msg);
    this.name = "RouterConnectionError";
  }
}

/** Returns true when the fetch error is a connection-refused / unreachable error. */
export function isRouterDown(e: unknown): boolean {
  const msg = ((e as Error)?.message ?? String(e)).toLowerCase();
  return (
    msg.includes("unable to connect") ||
    msg.includes("econnrefused") ||
    msg.includes("connection refused") ||
    msg.includes("fetch failed") ||
    msg.includes("network socket disconnected")
  );
}
