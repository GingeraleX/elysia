/**
 * Transport plumbing shared by the local and cloud extractors: the optional
 * GenAI loader, the endpoint credential, the endpoint health probe, the
 * "endpoint is down" classifier and the two small helpers (sleep, csvToText).
 *
 * Nothing here builds a prompt or parses a record, so a test of the pure stages
 * never loads this module.
 */
import type { GoogleGenAI } from "@google/genai";
import {
  healthUrl,
  LOCAL_SLOT_HEALTH_KEYS,
  LOCAL_SLOT_NAMES,
  resolveLocalEndpoint,
} from "../../../domain/inference/model-registry";
import type { LocalSlot } from "../../../domain/inference/model-registry";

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
 * Headers for a call to the local endpoint.
 *
 * llama.cpp is started with --api-key and answers 401 to anything else; the legacy
 * temp_router ignored auth, which is why these fetches used to send no credentials.
 * The credential comes from the shared endpoint rule, so the chat and the
 * ingestion are called with the same key.
 */
export function localAuthHeaders(settings?: Record<string, unknown>): Record<string, string> {
  const key = resolveLocalEndpoint(settings).apiKey;
  return { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
}

// ─────────────────────────────────────────────────
// ENDPOINT HEALTH
// ─────────────────────────────────────────────────

/**
 * What the configured endpoint reported about itself.
 *
 * `isRouter` is the distinction that matters: a multi-slot router names its
 * slots, so per-slot readiness can be gated on; a single-model server has no
 * slots, and for it being reachable IS the model being ready.
 */
export interface LocalEndpointHealth {
  /** The endpoint answered its health check. */
  reachable: boolean;
  /** The endpoint is a multi-slot router and reported per-slot readiness. */
  isRouter: boolean;
  /** Per-slot readiness — only meaningful when `isRouter` is true. */
  slots: Partial<Record<LocalSlot, boolean>>;
}

/**
 * Asks the configured endpoint how it is doing.
 *
 * The endpoint answers `/health` on its own origin — the router with its
 * per-slot report (`{"flash_8082": true, "brain_8081": false, "ocr_8083": true}`),
 * a single-model server with `{"status": "ok"}`.
 *
 * Nothing here guesses a port: the probe goes to the endpoint the tenant
 * configured, which is the whole point — a configured single-model server has
 * no slots to be down, and probing ports it never opened used to abort the
 * ingestion before it made a single model call.
 */
export async function probeLocalEndpoint(
  settings?: Record<string, unknown>,
  timeoutMs = 2000,
): Promise<LocalEndpointHealth> {
  const endpoint = resolveLocalEndpoint(settings);
  let report: unknown;
  try {
    const res = await fetch(healthUrl(endpoint.base), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { reachable: false, isRouter: false, slots: {} };
    report = await res.json();
  } catch {
    return { reachable: false, isRouter: false, slots: {} };
  }
  if (typeof report !== "object" || report === null) {
    return { reachable: true, isRouter: false, slots: {} };
  }
  const health = report as Record<string, unknown>;
  const slots: Partial<Record<LocalSlot, boolean>> = {};
  for (const slot of LOCAL_SLOT_NAMES) {
    const value = health[LOCAL_SLOT_HEALTH_KEYS[slot]];
    if (typeof value === "boolean") slots[slot] = value;
  }
  return { reachable: true, isRouter: Object.keys(slots).length > 0, slots };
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
 * Thrown when the local endpoint is not reachable at all (ECONNREFUSED /
 * "Unable to connect"), or when a router reports a slot that is not running.
 * Distinct from a transient HTTP error. The WS handler catches this to
 * immediately abort the ingestion loop and send a clear error message to the
 * frontend instead of silently producing 0 records.
 *
 * `detail` is the technical reason (slot names, ports, model names); it is
 * classified into one user-facing sentence here, so callers below never build
 * prose themselves.
 *
 * `endpoint` is the configured base, and `isRouter` says whether that endpoint
 * is a multi-slot router. A router's slots can be named in the message; a
 * single-model server has none, so the message names the endpoint itself
 * instead of sending the operator after slots that do not exist.
 */
export interface RouterConnectionFailure {
  detail?: string;
  stackMode?: string;
  /** The configured local endpoint, named when it is the thing that is wrong. */
  endpoint?: string;
  /** Whether the configured endpoint is a multi-slot router. */
  isRouter?: boolean;
}

/**
 * The message for an endpoint that is not a router: there are no slots to wait
 * for, so the operator is told which server to start.
 */
function endpointUnreachable(
  endpoint: string | undefined,
  isRouter: boolean | undefined,
): string | null {
  if (isRouter !== false || !endpoint) return null;
  return `⚡ The configured local endpoint ${endpoint} is not reachable. Start the server at that address, then try again.`;
}

export class RouterConnectionError extends Error {
  constructor({ detail, stackMode, endpoint, isRouter }: RouterConnectionFailure = {}) {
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
            endpointUnreachable(endpoint, isRouter) ??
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
          : (endpointUnreachable(endpoint, isRouter) ??
            "The local AI stack is not running. Check the GPU Stack Status in Settings and wait for all required slots to show Ready.");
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
