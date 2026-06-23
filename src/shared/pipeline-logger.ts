/**
 * PipelineLogger — structured trace logger for the ingestion pipeline.
 *
 * All output goes to console.log / console.warn / console.error so it appears in:
 *   - `bun run dev` terminal output (direct)
 *   - Docker logs: `docker logs enviria-backend`
 *   - Any stdout/stderr log forwarder
 *
 * Every line passes one threshold: the logging level of the tenant whose
 * activity is being logged, read from the ambient context (see
 * `tenant-log-context.ts`). A tenant with no policy of its own falls back to the
 * deployment default, which is seeded from LOG_LEVEL and rewritten by the owner
 * panel. So the level an operator reads for a tenant is the level that tenant's
 * lines are filtered by, and a line logged outside any tenant context — boot,
 * a background pass — uses the deployment default. This module is the only place
 * in `backend/src` that calls console — `tests/no-reqs/console-boundary.test.ts`
 * holds that line, because a raw `console.warn` elsewhere would print at a level
 * the owner did not choose.
 *
 * Output format:
 *   [PIPELINE HH:MM:SS.mmm] ▶ STAGE  key=val  key=val
 *
 * Example:
 *   [PIPELINE 14:23:01.421] ▶ WS_RECEIVED    mode=local  files=2  collection=MyReport
 *   [PIPELINE 14:23:01.567] ▶ PREPROCESS_DONE  file=report.pdf  pages=3  mime=text/plain
 *   [PIPELINE 14:23:04.123] ▶ EXTRACT_DONE   file=report.pdf (Page 1/3)  records=4  finish=stop
 *
 * Stages used in the ingestion pipeline:
 *   WS_RECEIVED, TENANT_RESOLVED, SETTINGS_LOADED,
 *   PREPROCESS_START, PREPROCESS_DONE,
 *   EXTRACT_START, EXTRACT_DONE, EXTRACT_WARN, EXTRACT_ERROR,
 *   EMBED_START, EMBED_DONE, EMBED_WARN,
 *   WEAVIATE_INSERT_START, WEAVIATE_INSERT_DONE, WEAVIATE_INSERT_ERROR,
 *   METADATA_REGISTERED, METADATA_ERROR,
 *   PIPELINE_DONE, PIPELINE_ABORT,
 *   SLOT_HEALTH, OCR_FALLBACK, PDF_DECISION, PDF_IMAGES, PDF_TEXT,
 *   TXT_DECODE, TXT_CONTENT_PREVIEW, BRAIN_ROUTE, BRAIN_SLOT_HEALTH
 */

import { createConfigStore } from "./config-store";
import { currentTenantLogContext } from "./tenant-log-context";

/** The levels, quietest last. The order is the threshold's order. */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** What the deployment logs, and how much of an error it prints. */
export interface LoggingPolicy {
  loggingLevel: LogLevel;
  enableDetailedLogging: boolean;
}

function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * The policy a deployment boots with, before any owner has written one.
 *
 * An unrecognised level falls back to `info` rather than being stored: a
 * threshold built from a value nobody admits would silence the process, and a
 * silent backend is a worse failure than a noisy one.
 */
export function loggingPolicyFromEnv(env: Record<string, string | undefined>): LoggingPolicy {
  const named = (env.LOG_LEVEL || "").toLowerCase();
  return {
    loggingLevel: isLogLevel(named) ? named : "info",
    enableDetailedLogging: env.ENABLE_DETAILED_LOGGING === "true",
  };
}

/**
 * The deployment default: what a tenant with no policy of its own runs at, and
 * what a line outside any tenant context (boot, a background pass) uses. Seeded
 * from the environment, rewritten by the owner panel's deployment-wide save and
 * by `loadDeploymentSettings` at boot.
 */
const globalPolicy = createConfigStore<LoggingPolicy>(loggingPolicyFromEnv(process.env));

/**
 * The policies owners have set per tenant, keyed by tenant id. A tenant absent
 * here has never been edited and follows the deployment default — there is no
 * row written for it, the same rule the singleton deployment row follows.
 */
const tenantPolicies = new Map<string, LoggingPolicy>();

/** The policy a tenant runs at: its own if it has one, else the default. */
function policyFor(tenantId: string | undefined): LoggingPolicy {
  if (tenantId) {
    const own = tenantPolicies.get(tenantId);
    if (own) return own;
  }
  return globalPolicy.get();
}

/** The policy in force for the line being written: the ambient tenant's. */
function activePolicy(): LoggingPolicy {
  return policyFor(currentTenantLogContext());
}

/** The deployment default. What the owner panel reads when targeting none. */
export function peekLoggingPolicy(): LoggingPolicy {
  return globalPolicy.get();
}

/**
 * Apply an owner's change to the deployment default. Takes a partial so a panel
 * that edits one field cannot silently reset the other.
 */
export function setLoggingPolicy(patch: Partial<LoggingPolicy>): LoggingPolicy {
  return globalPolicy.update((current) => mergePolicy(current, patch));
}

/** The policy a tenant runs at, falling back to the deployment default. */
export function peekTenantLoggingPolicy(tenantId: string): LoggingPolicy {
  return policyFor(tenantId);
}

/**
 * Apply an owner's change to one tenant. Merged against the policy that tenant
 * currently runs at (its own, or the default it inherits), so editing one field
 * keeps the other at the value in force rather than resetting it.
 */
export function setTenantLoggingPolicy(
  tenantId: string,
  patch: Partial<LoggingPolicy>,
): LoggingPolicy {
  const next = mergePolicy(policyFor(tenantId), patch);
  tenantPolicies.set(tenantId, next);
  return next;
}

/** Merge a partial write over a policy, dropping a level outside the union. */
function mergePolicy(current: LoggingPolicy, patch: Partial<LoggingPolicy>): LoggingPolicy {
  return {
    loggingLevel: isLogLevel(patch.loggingLevel) ? patch.loggingLevel : current.loggingLevel,
    enableDetailedLogging:
      typeof patch.enableDetailedLogging === "boolean"
        ? patch.enableDetailedLogging
        : current.enableDetailedLogging,
  };
}

/** Whether a line at `level` is loud enough to be printed for this tenant. */
function admits(level: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(activePolicy().loggingLevel);
}

/** Write informational output through one stdout boundary. */
export function logInfo(...args: unknown[]): void {
  if (!admits("info")) return;
  // eslint-disable-next-line no-console -- This module owns informational stdout for the backend.
  console.log(...args);
}

/** Write developer diagnostics: payload dumps, claimed ids, per-chunk traces. */
export function logDebug(...args: unknown[]): void {
  if (!admits("debug")) return;
  // eslint-disable-next-line no-console -- This module owns informational stdout for the backend.
  console.log(...args);
}

/**
 * Write a warning. Arguments pass through as given: a caller's `⚠️ …:` line is
 * already formatted, and this boundary adds the threshold, not a new format.
 */
export function logWarn(...args: unknown[]): void {
  if (!admits("warn")) return;
  console.warn(...args);
}

/** Write an error, with the stack of every Error it carries when detailed. */
export function logError(...args: unknown[]): void {
  if (!admits("error")) return;
  const detail = activePolicy().enableDetailedLogging ? errorStacks(args) : "";
  console.error(...args, ...(detail ? [detail] : []));
}

function ts(): string {
  const n = new Date();
  return (
    n.getHours().toString().padStart(2, "0") +
    ":" +
    n.getMinutes().toString().padStart(2, "0") +
    ":" +
    n.getSeconds().toString().padStart(2, "0") +
    "." +
    n.getMilliseconds().toString().padStart(3, "0")
  );
}

function formatPairs(data?: Record<string, unknown>): string {
  if (!data) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    // JSON.stringify(new Error(...)) is "{}", so the one field that mattered
    // was the one field the line dropped.
    if (v instanceof Error) {
      parts.push(`${k}=${v.message}`);
    } else if (typeof v === "object") {
      parts.push(`${k}=${JSON.stringify(v)}`);
    } else {
      parts.push(`${k}=${v}`);
    }
  }
  return parts.length ? "  " + parts.join("  ") : "";
}

/** Where the errors a line carries came from, for a detailed error line. */
function errorStacks(values: readonly unknown[]): string {
  const stacks = values
    .filter((v): v is Error => v instanceof Error && typeof v.stack === "string")
    .map((error) => error.stack);
  return stacks.length ? "\n" + stacks.join("\n") : "";
}

/**
 * Log a pipeline stage event.
 *
 * @param stage  Short ALL_CAPS stage label (e.g. "EXTRACT_DONE")
 * @param data   Key-value pairs to include in the log line
 * @param level  "info" (default) | "debug" | "warn" | "error"
 */
export function plog(
  stage: string,
  data?: Record<string, unknown>,
  level: LogLevel = "info",
): void {
  if (!admits(level)) return;
  const stacks =
    level === "error" && activePolicy().enableDetailedLogging
      ? errorStacks(Object.values(data ?? {}))
      : "";
  const line = `[PIPELINE ${ts()}] ▶ ${stage.padEnd(24)}${formatPairs(data)}${stacks}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else logInfo(line);
}

/**
 * Log a visual section separator (makes long logs easier to scan).
 * @param title  Short description of the section
 */
export function plogSection(title: string): void {
  logInfo(`[PIPELINE ─────────────────────────────] ${title}`);
}

/**
 * Format a byte count as human-readable: "142 KB", "2.1 MB", "840 B"
 */
export function fmtBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/**
 * Approximate raw byte size of a base64 string (without decoding).
 */
export function b64Bytes(b64: string): number {
  return Math.round(b64.length * 0.75);
}
