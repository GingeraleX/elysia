/**
 * Model output → records.
 *
 * Everything in this module is pure: it takes text a model produced and returns
 * the records it could salvage. Nothing here imports a client, reads the
 * environment or touches a store, which is what makes it testable without a
 * model call.
 */
import { logInfo, logWarn } from "../../shared/pipeline-logger";
import type { ExtractedRecord } from "./record";

// ─────────────────────────────────────────────────
// PLACEHOLDER IMAGE GENERATION
// Mirrors importer.py get_placeholder_image() — deterministic, no API key needed.
// ─────────────────────────────────────────────────

function getPlaceholderImage(category: string, keywords: string[], existingUrl: string): string {
  if (existingUrl && existingUrl.length > 5) return existingUrl;

  const firstName = (keywords[0] ?? "Item").slice(0, 20);
  const safe = encodeURIComponent(firstName);
  const cat = category.toLowerCase();

  if (cat.includes("staff") || cat.includes("profilo") || cat.includes("person")) {
    return `https://ui-avatars.com/api/?name=${safe}&background=2e2e2e&color=f3f3f3&bold=true`;
  }
  if (
    cat.includes("chart") ||
    cat.includes("report") ||
    cat.includes("analytic") ||
    cat.includes("financial")
  ) {
    return `https://placehold.co/600x400/1a1a1a/5ea5cf/png?text=${safe}+Report`;
  }
  return `https://placehold.co/400x400/2e2e2e/a7a5a5/png?text=${safe}`;
}

// ─────────────────────────────────────────────────
// THINKING BLOCK STRIPPER
// Removes reasoning/thinking blocks from all supported model families before
// passing output to the JSON parser.  Must run BEFORE parseExtractionJson.
//
// Supported formats:
//   Gemma 4          <|channel>thought\n...<channel|>
//   Qwen3/DeepSeek   <think>...</think>
//   Legacy           <thinking>...</thinking>
// ─────────────────────────────────────────────────

export function stripThinkingBlocks(text: string): string {
  // Gemma 4: <|channel>thought ... <channel|>
  let out = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, "");
  // Qwen3 / DeepSeek-R1: <think>...</think>
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, "");
  // Legacy / Claude-style: <thinking>...</thinking>
  out = out.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "");

  // ── Handle UNCLOSED thinking blocks ──────────────────────────────────────
  // When the model hits max_tokens mid-think, it stops generating without
  // emitting a closing </think> tag. The open tag + partial reasoning then
  // goes into the JSON parser and blows up.  Strip from any remaining open
  // tag to end-of-string so we at least return whatever JSON came BEFORE.
  out = out.replace(/<think>[\s\S]*$/gi, "");
  out = out.replace(/<\|channel>thought[\s\S]*$/gi, "");
  out = out.replace(/<thinking>[\s\S]*$/gi, "");

  const stripped = out.trim();
  if (stripped.length < text.trim().length) {
    const removedChars = text.trim().length - stripped.length;
    if (process.env.NODE_ENV !== "production") {
      logInfo(`[IngestionEngine] stripThinkingBlocks: removed ${removedChars} chars`);
    }
  }
  return stripped;
}

// ─────────────────────────────────────────────────
// JSON PARSER  (mirrors parse_json() in ingest_ocr.py)
// ─────────────────────────────────────────────────

export function parseExtractionJson(text: string): ExtractedRecord[] {
  const body = text
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();
  if (!body) return [];

  // 1. Whole payload — array or single object, the shape the prompt documents.
  const openBracket = body.indexOf("[");
  const openBrace = body.indexOf("{");
  if (openBracket !== -1 && (openBrace === -1 || openBracket < openBrace)) {
    const recs = recordsFromJson(body.slice(openBracket, body.lastIndexOf("]") + 1));
    if (recs.length) return recs;
  }
  if (openBrace !== -1) {
    const recs = recordsFromJson(body.slice(openBrace, body.lastIndexOf("}") + 1));
    if (recs.length) return recs;
  }

  // 2. Salvage — one balanced object at a time.
  // Local models commonly emit NDJSON, or get cut off at max_tokens inside a big
  // array. Both used to yield 0 records (one bad blob = whole file dropped); this
  // keeps every record that was actually completed.
  const salvaged: ExtractedRecord[] = [];
  for (const chunk of scanObjects(body)) salvaged.push(...recordsFromJson(chunk));
  if (salvaged.length === 0 && body) {
    logWarn("[IngestionEngine] JSON parse failed — no complete object in response");
  }
  return salvaged;
}

/** Parses a candidate JSON string into records, tolerating the two defects that
 *  actually show up in local-model output: trailing commas and raw newlines inside
 *  string literals. Also unwraps {"records": [...]}-style envelopes. */
function recordsFromJson(s: string): ExtractedRecord[] {
  if (!s) return [];
  for (const attempt of [s, repairJson(s)]) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue;
    }
    if (Array.isArray(parsed)) return toRecords(parsed);
    if (parsed && typeof parsed === "object") {
      const nested = Object.values(parsed as Record<string, unknown>).find(
        (v) => Array.isArray(v) && v.length > 0 && typeof v[0] === "object",
      );
      if (Array.isArray(nested)) return toRecords(nested as unknown[]);
      return toRecords([parsed]);
    }
  }
  return [];
}

function toRecords(items: unknown[]): ExtractedRecord[] {
  const out: ExtractedRecord[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    try {
      out.push(normalizeRecord(item as Partial<ExtractedRecord>));
    } catch {
      /* skip malformed record */
    }
  }
  return out;
}

function repairJson(s: string): string {
  return s
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/"((?:[^"\\]|\\.)*)"/gs, (_m, inner: string) => `"${inner.replace(/\r?\n/g, "\\n")}"`);
}

/** Every balanced {...} block, ignoring braces inside string literals. */
function scanObjects(s: string): string[] {
  const out: string[] = [];
  let depth = 0,
    start = -1,
    inStr = false,
    esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}") {
      if (depth > 0) depth--;
      if (depth === 0 && start >= 0) {
        out.push(s.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function normalizeRecord(r: Partial<ExtractedRecord>): ExtractedRecord {
  // primary_value → float (mirrors Python cleanup in importer.py)
  let pVal = 0.0;
  const rawVal: unknown = r.primary_value;
  if (rawVal !== null && rawVal !== undefined) {
    try {
      if (typeof rawVal === "string") {
        let clean = (rawVal as string).replace(/[€$£]/g, "").replace(/\s/g, "").trim();
        // Italian thousand separator: "1.254.780" or "1.254.780,00"
        if (/\d\.\d{3}/.test(clean) && clean.includes(",")) {
          clean = clean.replace(/\./g, "").replace(",", ".");
        } else if (/\d\.\d{3}/.test(clean)) {
          clean = clean.replace(/\./g, "");
        } else {
          clean = clean.replace(",", ".");
        }
        pVal = parseFloat(clean) || 0;
      } else {
        pVal = parseFloat(String(rawVal)) || 0;
      }
    } catch {
      pVal = 0;
    }
  }

  // raw_details string → object
  let rawDetails: Record<string, unknown> = {};
  const rawDetailsVal: unknown = r.raw_details;
  if (typeof rawDetailsVal === "string") {
    try {
      rawDetails = JSON.parse(rawDetailsVal as string);
    } catch {
      rawDetails = {};
    }
  } else if (rawDetailsVal && typeof rawDetailsVal === "object") {
    rawDetails = rawDetailsVal as Record<string, unknown>;
  }

  // chart_values → float[]
  const chartValues: number[] = [];
  if (Array.isArray(r.chart_values)) {
    for (const v of r.chart_values) {
      try {
        chartValues.push(parseFloat(String(v)) || 0);
      } catch {
        chartValues.push(0);
      }
    }
  }

  // keywords → string[]
  let keywords: string[] = [];
  if (Array.isArray(r.keywords)) keywords = r.keywords.map((k) => String(k));

  const category = String(r.category ?? "Operational Procedure");
  const imageUrl = getPlaceholderImage(category, keywords, String(r.image_url ?? ""));

  return {
    content: String(r.content ?? ""),
    category,
    keywords,
    primary_date: r.primary_date ?? null,
    primary_value: pVal,
    status: String(r.status ?? ""),
    priority: String(r.priority ?? ""),
    image_url: imageUrl,
    chart_labels: Array.isArray(r.chart_labels) ? r.chart_labels.map(String) : [],
    chart_values: chartValues,
    raw_details: rawDetails,
    source_filename: r.source_filename,
    // Ticket fields
    ticket_url: r.ticket_url ? String(r.ticket_url) : undefined,
    ticket_author: r.ticket_author ? String(r.ticket_author) : undefined,
    ticket_updated_at: r.ticket_updated_at ? String(r.ticket_updated_at) : undefined,
    ticket_comments: typeof r.ticket_comments === "number" ? r.ticket_comments : undefined,
    // Product fields
    product_name: r.product_name ? String(r.product_name) : undefined,
    product_brand: r.product_brand ? String(r.product_brand) : undefined,
    product_category: r.product_category ? String(r.product_category) : undefined,
    product_subcategory: r.product_subcategory ? String(r.product_subcategory) : undefined,
    product_price: r.product_price ? parseFloat(String(r.product_price)) || undefined : undefined,
    product_rating: r.product_rating
      ? parseFloat(String(r.product_rating)) || undefined
      : undefined,
    product_colors: Array.isArray(r.product_colors) ? r.product_colors.map(String) : undefined,
    product_tags: Array.isArray(r.product_tags) ? r.product_tags.map(String) : undefined,
    product_description: r.product_description ? String(r.product_description) : undefined,
    // Conversation / thread fields
    conversation_id: r.conversation_id ? String(r.conversation_id) : undefined,
    conversation_messages: Array.isArray(r.conversation_messages)
      ? (r.conversation_messages as ExtractedRecord["conversation_messages"])
      : undefined,
    // Single message fields
    message_author: r.message_author ? String(r.message_author) : undefined,
    message_timestamp: r.message_timestamp ? String(r.message_timestamp) : undefined,
    // Document fields
    doc_title: r.doc_title ? String(r.doc_title) : undefined,
    doc_author: r.doc_author ? String(r.doc_author) : undefined,
    doc_date: r.doc_date ? String(r.doc_date) : undefined,
    doc_collection_name: r.doc_collection_name ? String(r.doc_collection_name) : undefined,
  };
}
