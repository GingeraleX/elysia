import type { ViewEnvironmentPayload } from "@enviria/contracts";
import { redactSecrets } from "./raw-audit";

/**
 * `view_environment` — the reasoning view's evidence of what the agent looked at.
 *
 * Upstream's Python tree exposes a dedicated `view_environment` tool: before
 * answering a content question the decision agent calls it to inspect the
 * records the environment actually holds, and the result is streamed to the
 * frontend as a `ViewEnvironment` update. Enviria's tools return their records
 * directly to the turn, so no extra tool call is needed — but the *evidence*
 * had nowhere to go: the reasoning view could say "retrieved 4 records" and
 * never let the reader see which ones.
 *
 * So the payload here is built from the real tool outcome of the turn:
 *
 *   - `tool_names`        the tool that produced the records
 *   - `metadata_keys`     the columns of the preview, after redaction
 *   - `metadata_values`   the manifest (collections queried, record count)
 *   - `environment_preview` up to {@link MAX_PREVIEW_ROWS} capped rows
 *
 * Three constraints make this safe to stream:
 *
 * 1. **Authorization is by construction.** The records come from the turn's own
 *    tenant-filtered retrieval, and nothing in the payload accepts an id from
 *    the client, so there is no path to another tenant's data.
 * 2. **No secrets.** Columns whose name looks like a credential are dropped
 *    outright, and every remaining string is passed through the same
 *    `redactSecrets` used for raw auditing before it is truncated.
 * 3. **Not persisted.** This is live trace, like `graph` and `edge`: a preview
 *    of tenant rows is exactly the kind of thing that must not be written with
 *    the transcript, where it would outlive the retrieval that authorised it.
 */

/** Rows shown in the preview. Enough to recognise a shape, not a data export. */
export const MAX_PREVIEW_ROWS = 10;

/** Columns kept. Records with wide `raw_details` must not turn into a dump. */
export const MAX_PREVIEW_COLUMNS = 12;

/** Per-cell character cap, applied after redaction. */
export const MAX_CELL_CHARS = 240;

/**
 * Column names that are dropped before anything is inspected. Deliberately
 * broader than the redaction patterns: a column called `api_key` should never
 * reach the client at all, not even masked.
 */
const SECRET_KEY_PATTERN =
  /(api[_-]?key|apikey|authorization|cookie|credential|password|passwd|private[_-]?key|secret|token)/i;

/**
 * Columns that are never useful as a preview cell: nested object dumps and the
 * chart series the tool already rendered as a chart. Dropping them keeps the
 * table readable and the payload small.
 */
const OMITTED_KEYS = new Set(["raw_details", "chart_labels", "chart_values"]);

export type { ViewEnvironmentPayload } from "@enviria/contracts";

/**
 * Make one cell safe to stream: redact credentials from strings, flatten
 * structures to a truncated JSON string, and leave primitives alone.
 */
export function sanitiseCell(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (value === undefined) return null;
  const text = typeof value === "string" ? value : safeStringify(value);
  const redacted = redactSecrets(text);
  return redacted.length > MAX_CELL_CHARS
    ? `${redacted.slice(0, MAX_CELL_CHARS)}…`
    : redacted;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // Circular or unserialisable: a placeholder beats breaking the turn.
    return String(value);
  }
}

/** True when a column must be dropped before its value is ever read. */
export function isSensitiveKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/** A row-shaped value: the only thing the preview can read columns from. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The column set of the preview: the union of the first rows' keys, minus
 * secrets and noisy structures, in first-seen order, capped.
 */
export function previewColumns(records: Array<Record<string, unknown>>): string[] {
  const seen: string[] = [];
  for (const record of records.slice(0, MAX_PREVIEW_ROWS)) {
    for (const key of Object.keys(record)) {
      if (seen.length >= MAX_PREVIEW_COLUMNS) return seen;
      if (seen.includes(key)) continue;
      if (OMITTED_KEYS.has(key) || isSensitiveKey(key)) continue;
      seen.push(key);
    }
  }
  return seen;
}

/**
 * Build the payload from a tool outcome, or `null` when there is nothing to
 * show. A turn that retrieved nothing gets no view entry: an empty table would
 * claim the agent looked at data that does not exist.
 */
export function buildViewEnvironment(input: {
  tools: string[];
  metadata: Array<[string, unknown]>;
  /**
   * Whatever the tool returned. `EnvRecord[]` is what production passes, and an
   * interface has no implicit index signature, so the old `Array<Record<string,
   * unknown>>` forced the caller to assert twice. Narrowing here is both honest
   * and safer: a non-object element is dropped instead of reaching `Object.keys`.
   */
  records: readonly unknown[] | null | undefined;
}): ViewEnvironmentPayload | null {
  const records = (input.records ?? []).filter(isRecord);
  if (records.length === 0) return null;

  const columns = previewColumns(records);
  if (columns.length === 0) return null;

  const preview = records.slice(0, MAX_PREVIEW_ROWS).map((record) => {
    const row: Record<string, unknown> = {};
    for (const column of columns) {
      row[column] = sanitiseCell(record[column]);
    }
    return row;
  });

  return {
    tool_names: input.tools,
    metadata_keys: input.metadata.map(([key]) => key),
    metadata_values: input.metadata.map(([, value]) => value),
    environment_preview: preview,
  };
}
