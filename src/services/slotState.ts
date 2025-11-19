/**
 * slotState.ts — Shared ingestion/slot state for cross-module access.
 *
 * Extracted from index.ts and api.ts to avoid circular imports.
 * Both modules import from here instead of cross-referencing each other.
 */

/**
 * True while a WS process_collection ingestion loop is running.
 * Checked by applyModelConfig() to prevent model hot-swaps mid-ingestion.
 */
export let ingestionActive = false;

/** Set the ingestion lock. Called from index.ts WS handler. */
export function setIngestionActive(value: boolean): void {
  ingestionActive = value;
}

