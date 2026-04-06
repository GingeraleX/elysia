/**
 * PipelineLogger — structured trace logger for the ingestion pipeline.
 *
 * All output goes to console.log / console.warn / console.error so it appears in:
 *   - `bun run dev` terminal output (direct)
 *   - Docker logs: `docker logs enviria-backend`
 *   - Any stdout/stderr log forwarder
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

type LogLevel = "info" | "warn" | "error";

/** Write informational output through one stdout boundary. */
export function logInfo(...args: unknown[]): void {
  // eslint-disable-next-line no-console -- This module owns informational stdout for the backend.
  console.log(...args);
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
    if (typeof v === "object") {
      parts.push(`${k}=${JSON.stringify(v)}`);
    } else {
      parts.push(`${k}=${v}`);
    }
  }
  return parts.length ? "  " + parts.join("  ") : "";
}

/**
 * Log a pipeline stage event.
 *
 * @param stage  Short ALL_CAPS stage label (e.g. "EXTRACT_DONE")
 * @param data   Key-value pairs to include in the log line
 * @param level  "info" (default) | "warn" | "error"
 */
export function plog(
  stage: string,
  data?: Record<string, unknown>,
  level: LogLevel = "info",
): void {
  const line = `[PIPELINE ${ts()}] ▶ ${stage.padEnd(24)}${formatPairs(data)}`;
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
