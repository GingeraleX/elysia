/**
 * Which field-display mapping a request carries, and which one wins.
 *
 * `POST /api/import/start` declares the mapping twice: at the top level of the
 * body and inside `embedder_config`. The handler only ever read the nested copy,
 * while the import wizard sends the top-level one — so every display type chosen
 * in the UI was dropped before it could reach the collection metadata's
 * `display_mappings`.
 *
 * The top level is the live contract: the request cast declares it and
 * `data-import-hub.tsx` sends it. The nested copy is kept as a fallback for
 * callers that predate it, and when both are present the top level wins per
 * field — a caller that sends both gets the newer answer for the fields it names
 * and the older one for the rest, rather than losing either set.
 *
 * This lives apart from the route so it can be tested without the ingestion
 * pipeline: reaching the same code through the handler means embedding a file.
 */

/** Display types a field may be rendered as; anything else falls back to text. */
export const VALID_DISPLAY_TYPES: ReadonlySet<string> = new Set([
  "text",
  "image",
  "table",
  "chart_bar",
  "chart_line",
  "chart_scatter",
  "entity",
  "document",
  "product",
  "person",
  "event",
  "link",
]);

export interface DisplayTypeSources {
  /** `body.field_display_types` — what the import wizard sends. */
  topLevel?: unknown;
  /** `body.embedder_config.field_display_types` — the legacy placement. */
  nested?: unknown;
}

/**
 * One placement, reduced to the fields it actually names.
 *
 * A malformed value is not a reason to drop the field: an unrecognised type
 * renders as text, which is what the collection metadata editor does with the
 * same input.
 */
function asMapping(value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [field, dtype] of Object.entries(value)) {
    out[field] = typeof dtype === "string" && VALID_DISPLAY_TYPES.has(dtype) ? dtype : "text";
  }
  return out;
}

/** Both placements, merged with the top level applied last so it wins per field. */
export function resolveDisplayTypes(sources: DisplayTypeSources): Record<string, string> {
  return { ...asMapping(sources.nested), ...asMapping(sources.topLevel) };
}
