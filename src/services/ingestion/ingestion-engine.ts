/**
 * IngestionEngine — Amorph Multi-Content Extraction
 *
 * Ports remote/features/importer.py (V6.0 FINAL GOLDEN) to TypeScript.
 * Key upgrades vs original:
 *  - Pass-1 global context detection (company name + year from first page)
 *  - Italian-bilingual prompt with all structural repair rules from importer.py
 *  - Placeholder image generation (mirrors get_placeholder_image())
 *  - Amorphic MIME router: image/* | text/* | CSV | JSON | DOCX
 *  - 1-second rate-limit delay between Gemini calls (mirrors time.sleep(1))
 *
 * Routing:
 *   Cloud: Gemini 2.0 Flash Vision  (image/png, image/jpeg, DOCX, PDF blob)
 *   Local: Qwen 3 via temp_router   (markdown text pre-extracted by DeepSeek-OCR-2)
 */

import type { ProcessingMode} from "../model-registry";
import { LOCAL_ROUTER_PORTS, LOCAL_CONFIG, resolveOcrModel, resolveCloudModel, resolveLocalModel, getMaxOutputTokens } from "../model-registry";
import { plog, fmtBytes, logInfo } from "../pipeline-logger";
import type { GoogleGenAI, Part } from "@google/genai";

/**
 * Structural alias for the dynamically-imported @google/genai client.
 * The package is an optional (cloud-mode) dependency loaded via dynamic import
 * inside try/catch, so we reference its constructor type instead of importing
 * the value statically.
 */
type GenAIConstructor = typeof GoogleGenAI;

/**
 * Loads the optional cloud client, or null when the package is not installed.
 * Cloud mode is the only consumer, so a missing package must degrade to "no
 * cloud extraction" rather than crash the process at import time.
 */
async function loadGenAI(): Promise<GenAIConstructor | null> {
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
function localAuthHeaders(settings?: Record<string, unknown>): Record<string, string> {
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
function localRouterBase(settings?: Record<string, unknown>): string {
  const raw = (
    (settings?.LOCAL_MODEL_API_BASE as string) ||
    process.env.LOCAL_MODEL_API_BASE ||
    "http://localhost:8090/v1"
  ).replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  return raw.endsWith("/v1") ? raw : `${raw}/v1`;
}

/** Text / extraction router URL — reads from tenant settings first. */
function getRouterUrl(settings?: Record<string, unknown>): string {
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
function getVisionUrl(settings?: Record<string, unknown>, visionModel?: string): string {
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
    return base.replace(/(https?:\/\/[^/:]+)(:\d+)?(\/v1)?$/, `$1:${port}/v1`) + "/chat/completions";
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
  timeoutMs = 2000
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
      const data = await res.json() as Record<string, unknown>;
      const portKey =
        port === 8081 ? "brain_8081" :
        port === 8082 ? "flash_8082" :
        port === 8083 ? "ocr_8083"   : null;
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
// SHARED EXTRACTION SCHEMA
// ─────────────────────────────────────────────────

export interface ExtractedRecord {
  content: string;
  category: string;
  keywords: string[];
  primary_date: string | null;
  primary_value: unknown;
  status: string;
  priority: string;
  image_url: string;
  chart_labels: string[];
  chart_values: number[];
  raw_details: unknown;
  source_filename?: string;
  // ── Ticket / issue display fields ──────────────────────────────────
  ticket_url?: string;
  ticket_author?: string;
  ticket_updated_at?: string;
  ticket_comments?: number;
  // ── Product / ecommerce display fields ─────────────────────────────
  product_name?: string;
  product_brand?: string;
  product_category?: string;
  product_subcategory?: string;
  product_price?: number;
  product_rating?: number;
  product_colors?: string[];
  product_tags?: string[];
  product_description?: string;
  // ── Conversation / thread display fields ───────────────────────────
  conversation_id?: string;
  conversation_messages?: Array<{
    author: string;
    content: string;
    timestamp: string;
    relevant: boolean;
  }>;
  // ── Single message display fields ──────────────────────────────────
  message_author?: string;
  message_timestamp?: string;
  // ── Document display fields ────────────────────────────────────────
  doc_title?: string;
  doc_author?: string;
  doc_date?: string;
  doc_collection_name?: string;
}

/** The 7 canonical business categories (English keys — stored in Weaviate schema) */
export const BUSINESS_CATEGORIES = [
  "Staff Profile",
  "Operational Procedure",
  "Service Catalog",
  "Client Record",
  "Supplier Record",
  "Financial Transaction",
  "Financial Report",
] as const;

// ─────────────────────────────────────────────────
// PASS-1: GLOBAL CONTEXT DETECTION
// Mirrors importer.py get_global_context() — runs on first page only,
// extracts company name + year for use as context_label in all pages.
// ─────────────────────────────────────────────────

export async function detectGlobalContext(
  imageBase64: string,
  mimeType: string,
  googleApiKey: string,
  settings?: Record<string, unknown>
): Promise<string> {
  const GoogleGenAI = await loadGenAI();
  if (!GoogleGenAI) return "";
  try {
    const ai = new GoogleGenAI({ apiKey: googleApiKey });
    const modelId = resolveCloudModel("base", settings) ?? resolveCloudModel("complex", settings);
    const result = await ai.models.generateContent({
      model: modelId,
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                "Analyze the header of this document. Identify Company Name and Year. " +
                "Reply with ONLY a short label (e.g. 'Studio Martelli 2024'). No explanation, no punctuation.",
            },
            { inlineData: { data: imageBase64, mimeType } },
          ],
        },
      ],
    });
    const label = (result.text ?? "").trim();
    // Accept only reasonably short, non-empty labels
    return label.length > 0 && label.length < 80 ? label : "";
  } catch {
    return "";
  }
}

/**
 * Local mode context detection — runs the same Pass-1 context detection
 * but via the local vision model (OCR slot :8083) with /no_think prefix.
 * Falls back to empty string on any error (non-fatal, like cloud version).
 */
export async function detectLocalContext(
  imageBase64: string,
  mimeType: string,
  settings?: Record<string, unknown>
): Promise<string> {
  // Check if the vision model (OCR slot) is available
  const healthy = await checkSlotHealth(8083, settings);
  if (!healthy) return "";

  const visionUrl = getVisionUrl(settings);
  const visionModel = (settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision";
  const dataUri = `data:${mimeType};base64,${imageBase64}`;

  try {
    const res = await fetch(visionUrl, {
      method: "POST",
      headers: localAuthHeaders(settings),
      body: JSON.stringify({
        model: visionModel,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "/no_think\nAnalyze the header of this document. Identify Company Name and Year. Reply with ONLY a short label (e.g. 'Studio Martelli 2024'). No explanation, no punctuation." },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          },
        ],
        temperature: 0.0,
        max_tokens: 128,
      }),
      signal: AbortSignal.timeout(15_000), // 15s timeout for context detection
    });

    if (!res.ok) return "";
    const data = await res.json() as Record<string, unknown>;
    const label = ((data as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content ?? "").trim();
    return label.length > 0 && label.length < 80 ? label : "";
  } catch {
    return "";
  }
}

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
  if (cat.includes("chart") || cat.includes("report") || cat.includes("analytic") || cat.includes("financial")) {
    return `https://placehold.co/600x400/1a1a1a/5ea5cf/png?text=${safe}+Report`;
  }
  return `https://placehold.co/400x400/2e2e2e/a7a5a5/png?text=${safe}`;
}

// ─────────────────────────────────────────────────
// EXTRACTION PROMPT
// Full bilingual (Italian-primary) port of importer.py V6.0 FINAL GOLDEN
// Includes all structural repair rules (TIPO A-F) and semantic parsing hints.
// ─────────────────────────────────────────────────

export function buildExtractionPrompt(context: string): string {
  return `You are a Senior Data Engineer. Extract structured JSON from corporate documents.
Source Context / Global Label: ${context}

═══════════════════════════════════════════════════════
SECTION 1 — VISUAL & STRUCTURAL REPAIR  🔧
═══════════════════════════════════════════════════════
You are reading a high-resolution rendering of a document page. Apply these fixes:

• STACKED NUMBERS: "27 000" on two lines → 27000. "41.50" then "0" below → 41500.
  If you see "41.500" do NOT split it — it's an Italian thousand-separator meaning 41,500.
• COLUMN SPLITS: Words broken across columns. "Gree" + "nTec" → "GreenTech".
• TABLE ROWS: Each visible row = one record. Do NOT merge rows. Do NOT skip rows.
• HEADERS/FOOTERS: Ignore page numbers, running headers, watermarks.

═══════════════════════════════════════════════════════
SECTION 2 — SEMANTIC PARSING HINTS (Markdown/Text)
═══════════════════════════════════════════════════════
• Heading (#, ##, ###) → defines CATEGORY/TOPIC for everything below it until next heading
• Bold (**Text**) → usually an ENTITY NAME or a KEY
• Bullet list (-, •, 1.) → items are RECORDS or KEYWORDS
• Code block (\`\`\`) → treat as Operational Procedure
• Explicit key-value ("**Categoria:** Finance") → extract the value directly
• Italian table headers: "Nome", "Ruolo", "Importo", "Data", "Scadenza" → map to schema fields

═══════════════════════════════════════════════════════
SECTION 3 — EXTRACTION TYPES (ALL must be extracted)
═══════════════════════════════════════════════════════

TYPE A — DATA ROWS (tables / spreadsheet rows)
  Each row = one record. De-normalize fully: include all column values in raw_details.
  Capture: name, VAT/fiscal code, amounts, dates, descriptions.

TYPE B — ENTITY PROFILES (people, companies)
  name, role, skills, schedule, notes → Staff Profile or Client Record.

TYPE C — NARRATIVES & SUMMARIES
  High-level paragraphs, KPI summaries → Financial Report or Operational Procedure.

TYPE D — PROTOCOLS & METADATA (Markdown/TXT files)
  If the whole file starts with "# Protocol X" → entire file = one record.
  Extract explicit keys (**Key:** value) directly into raw_details.

TYPE E — LISTS & STRUCTURAL ARRAYS  ← IMPORTANT
  Pattern: a heading followed by a list.
  Action: ONE record per list block.
  • content: heading + full readable list (for semantic search)
  • keywords: EVERY list item as its own keyword entry (for hybrid/BM25 search)

TYPE F — RICH DATA (time series, tickets, KPIs)
  Monthly/quarterly series → populate chart_labels ["Jan","Feb",...] and chart_values [10,20,...].
  Ticket/task status → extract "status" (Open/Closed/Aperto/Chiuso).
  Priority → extract "priority" (High/Medium/Low/Alta/Media/Bassa).

TYPE G — TICKETS / ISSUES / TASKS
  Pattern: GitHub issues, Jira tickets, helpdesk tickets, task trackers.
  Extract: title → content, URL → ticket_url, author/reporter → ticket_author,
           created_at + updated_at → primary_date + ticket_updated_at,
           status → status, priority → priority,
           comment count → ticket_comments (integer).

TYPE H — PRODUCTS / ECOMMERCE / SERVICE CATALOG
  Pattern: product sheets, price lists, catalogs, e-commerce exports.
  Extract: name → product_name, brand → product_brand,
           category → product_category, subcategory → product_subcategory,
           price → product_price (number), rating → product_rating (0–5),
           colors → product_colors (array), tags → product_tags (array),
           description → product_description, image → image_url.
  The category field MUST be "Service Catalog".

TYPE I — CONVERSATIONS / THREADS (email chains, Slack exports, chat logs)
  Pattern: multi-turn conversation data with participants and timestamps.
  Extract conversation_id (string), then each message as an element of
  conversation_messages array: { author, content, timestamp (ISO 8601), relevant: false }.
  The full conversation content (all messages joined) goes into content for vector search.

TYPE J — INDIVIDUAL MESSAGES
  Pattern: single messages extracted from a channel, inbox, or log.
  Extract: author → message_author, timestamp (ISO 8601) → message_timestamp.
  The message body goes into content for vector search.

TYPE K — DOCUMENTS / KNOWLEDGE BASE CHUNKS
  Pattern: documentation pages, wiki articles, PDFs, blog posts.
  Extract: title → doc_title, author (if present) → doc_author,
           date → doc_date, collection/source name → doc_collection_name.
  Each chunk keeps content = the actual text for semantic search.

═══════════════════════════════════════════════════════
SECTION 4 — CATEGORY MAPPING
═══════════════════════════════════════════════════════
Map EVERY record to exactly ONE of these 7 categories (use the exact English key):
  1. "Staff Profile"          — people, employees, bios, role descriptions, org charts
                                Triggers: name + role, CV, "Ruolo principale", "Responsabilità"
  2. "Operational Procedure"  — rules, how-to guides, protocols, internal processes, workflows
                                Triggers: numbered steps, "Procedura", code blocks, checklists
  3. "Service Catalog"        — products, services with prices, offerings, SKUs, price lists
                                Triggers: product name + price, catalog rows, e-commerce data
  4. "Client Record"          — customers, CRM entries, leads, client contacts
                                Triggers: "Cliente", customer name + contact details
  5. "Supplier Record"        — vendors, supplier contracts, cost agreements
                                Triggers: "Fornitore", vendor name + terms
  6. "Financial Transaction"  — individual money movements: invoices, payments, receipts, orders
                                Triggers: "Fattura", "Ricevuta", "Pagamento", invoice number,
                                IBAN, single amount + date + counterparty
  7. "Financial Report"       — aggregated financials, totals, KPIs, analytics, dashboards
                                Triggers: multiple amounts across periods, "Totale", "Riepilogo",
                                charts/tables with time series

CATEGORY DECISION RULE: When a document contains a single transaction with a payee,
amount, date and payment method → ALWAYS use "Financial Transaction", never "Operational Procedure".

═══════════════════════════════════════════════════════
SECTION 5 — CONTENT FIELD RULES  ⚠️ CRITICAL
═══════════════════════════════════════════════════════
• MUST start with "[${context}]" — required vector search prefix, NO EXCEPTIONS
• Write a NATURAL LANGUAGE SENTENCE — do NOT paste raw document text verbatim
• Write in the SAME LANGUAGE as the source document (Italian source → Italian content)
• Include ALL key details: names, amounts, dates, roles, descriptions, IBANs, VAT codes
• Be complete and specific — do not drop nuance
• NO JSON, NO bullet points, NO markdown inside the content field
• Think of content as what a human analyst would write in a case note about this record

CONTENT EXAMPLES by document type:
  Invoice  → "[${context}] Fattura nr. 3/2025 del 31/01/2025 emessa da Enviria s.r.l. a Autonoleggio Bianchi per anticipo progetto marketing annuale, imponibile €1.200 + IVA 22% €264 = totale €1.464, scadenza 31/01/2025, pagamento bonifico IBAN IT60X0542811101000000123456 Intesa."
  Profile  → "[${context}] Mario Rossi è Account Manager e Ads Specialist di Enviria: gestisce relazioni clienti, strategia ADV, funnel di acquisizione e coordina la produzione di campagne tra il cliente e il team creativo."
  Report   → "[${context}] Riepilogo fatturato Q1 2025: totale €42.500 su 3 clienti, crescita +12% rispetto Q1 2024, margine medio 38%."
  Procedure→ "[${context}] Procedura onboarding nuovo cliente: raccolta brief, firma contratto, kick-off entro 5 giorni lavorativi, prima consegna entro 2 settimane."

═══════════════════════════════════════════════════════
SECTION 6 — MANDATORY OUTPUT SCHEMA
═══════════════════════════════════════════════════════
Return JSON Lines: ONE complete record object per line. NO enclosing array, no markdown
fences, no explanation, no trailing commas. Never truncate an object mid-way — emit fewer
complete lines instead. Each line is parsed independently, so a complete line is a usable
record even if the whole answer is cut off.

{
    "content": "Full natural language sentence in source language. MUST start with '[${context}]'. Include all details.",
    "category": "Exactly one of the 7 English category strings",
    "keywords": ["keyword1", "keyword2", "every list item", "every entity name"],
    "primary_date": "YYYY-MM-DD or null",
    "primary_value": 0.0,
    "status": "Open/Closed/Aperto/Chiuso or empty string",
    "priority": "High/Medium/Low/Alta/Media/Bassa or empty string",
    "chart_labels": ["Label1", "Label2"],
    "chart_values": [10.5, 20.0],
    "image_url": "url or empty string",
    "raw_details": { "original_key": "original_value" },
    "ticket_url": "https://... or empty string",
    "ticket_author": "author name or empty string",
    "ticket_updated_at": "YYYY-MM-DD or empty string",
    "ticket_comments": 0,
    "product_name": "product name or empty string",
    "product_brand": "brand or empty string",
    "product_category": "category or empty string",
    "product_subcategory": "subcategory or empty string",
    "product_price": 0.0,
    "product_rating": 0.0,
    "product_colors": [],
    "product_tags": [],
    "product_description": "description or empty string",
    "conversation_id": "id or empty string",
    "conversation_messages": [],
    "message_author": "author or empty string",
    "message_timestamp": "ISO 8601 or empty string",
    "doc_title": "title or empty string",
    "doc_author": "author or empty string",
    "doc_date": "YYYY-MM-DD or empty string",
    "doc_collection_name": "collection name or empty string"
}
`;
}

/**
 * Simplified extraction prompt for small models (0.8B–2B) in conversation mode.
 * Much shorter than buildExtractionPrompt — focuses on producing ANY valid JSON
 * rather than the full schema. Small models can't follow complex multi-section prompts.
 */
export function buildSimpleExtractionPrompt(context: string): string {
  return `You are a data extraction assistant. Read the document and output JSON Lines.

RULES:
1. Output JSON Lines: ONE complete record object per line. NO enclosing array, no markdown, no explanation, no trailing text. Emit only lines you can finish.
2. Each person, item, transaction, or section = one object, on its own line.
3. "content": write a complete natural language sentence summarising this record.
   It MUST begin with "[${context}]". Do NOT copy the document text verbatim — paraphrase it.
4. "category": pick EXACTLY ONE from this list (copy the exact string):
   "Staff Profile" | "Operational Procedure" | "Service Catalog" | "Client Record" | "Supplier Record" | "Financial Transaction" | "Financial Report"
   Invoices/payments → "Financial Transaction". People/roles → "Staff Profile".
5. "keywords": array of key names, entities, topics — every important noun from the record.
6. "primary_date": YYYY-MM-DD if a date is present, else null.
7. "primary_value": the main numeric value (price, salary, total) as a number, else 0.
8. "raw_details": object with original key→value pairs from the source text.

EXAMPLE OUTPUT (replace all values with real data from the document — do not copy this):
{
    "content": "[${context}] Mario Rossi è il responsabile marketing con competenze in SEO, advertising e gestione clienti.",
    "category": "Staff Profile",
    "keywords": ["Mario Rossi", "marketing", "SEO", "advertising"],
    "primary_date": null,
    "primary_value": 0,
    "raw_details": { "nome": "Mario Rossi", "ruolo": "Responsabile Marketing" }
}`;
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
  const body = text.replace(/```json/gi, "").replace(/```/g, "").trim();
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
    console.warn("[IngestionEngine] JSON parse failed — no complete object in response");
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
    try { parsed = JSON.parse(attempt); } catch { continue; }
    if (Array.isArray(parsed)) return toRecords(parsed);
    if (parsed && typeof parsed === "object") {
      const nested = Object.values(parsed as Record<string, unknown>)
        .find((v) => Array.isArray(v) && v.length > 0 && typeof v[0] === "object");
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
    try { out.push(normalizeRecord(item as Partial<ExtractedRecord>)); } catch { /* skip malformed record */ }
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
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}") {
      if (depth > 0) depth--;
      if (depth === 0 && start >= 0) { out.push(s.slice(start, i + 1)); start = -1; }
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
    } catch { pVal = 0; }
  }

  // raw_details string → object
  let rawDetails: Record<string, unknown> = {};
  const rawDetailsVal: unknown = r.raw_details;
  if (typeof rawDetailsVal === "string") {
    try { rawDetails = JSON.parse(rawDetailsVal as string); } catch { rawDetails = {}; }
  } else if (rawDetailsVal && typeof rawDetailsVal === "object") {
    rawDetails = rawDetailsVal as Record<string, unknown>;
  }

  // chart_values → float[]
  const chartValues: number[] = [];
  if (Array.isArray(r.chart_values)) {
    for (const v of r.chart_values) {
      try { chartValues.push(parseFloat(String(v)) || 0); } catch { chartValues.push(0); }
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
    product_rating: r.product_rating ? parseFloat(String(r.product_rating)) || undefined : undefined,
    product_colors: Array.isArray(r.product_colors) ? r.product_colors.map(String) : undefined,
    product_tags: Array.isArray(r.product_tags) ? r.product_tags.map(String) : undefined,
    product_description: r.product_description ? String(r.product_description) : undefined,
    // Conversation / thread fields
    conversation_id: r.conversation_id ? String(r.conversation_id) : undefined,
    conversation_messages: Array.isArray(r.conversation_messages)
      ? r.conversation_messages as ExtractedRecord["conversation_messages"]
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

// ─────────────────────────────────────────────────
// RATE LIMIT HELPER — mirrors time.sleep(1) in importer.py
// ─────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─────────────────────────────────────────────────
// CSV HELPER — convert CSV text to a readable prose block for the LLM
// ─────────────────────────────────────────────────

function csvToText(csvText: string, filename: string): string {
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
// CLOUD ENGINE  (Gemini 2.0 Flash)
// ─────────────────────────────────────────────────

export async function extractCloud(
  imageBase64: string,
  mimeType: string,
  filename: string,
  context: string,
  googleApiKey: string,
  cloudModel?: string,
  settings?: Record<string, unknown>
): Promise<ExtractedRecord[]> {
  const GoogleGenAI = await loadGenAI();
  if (!GoogleGenAI) {
    console.warn("[IngestionEngine] @google/genai not installed — cloud extraction unavailable");
    return [];
  }

  const modelId = cloudModel ?? resolveCloudModel("complex", settings);

  try {
    const ai = new GoogleGenAI({ apiKey: googleApiKey });
    const prompt = buildExtractionPrompt(context);

    // Text-based MIME types: send as text part, not inline data
    let parts: Part[];
    if (mimeType === "text/plain" || mimeType === "text/markdown" || mimeType === "text/csv") {
      let textContent: string;
      try {
        textContent = Buffer.from(imageBase64, "base64").toString("utf-8");
      } catch {
        textContent = imageBase64;
      }
      if (mimeType === "text/csv") {
        textContent = csvToText(textContent, filename);
      }
      parts = [{ text: prompt }, { text: `File: ${filename}\n\n${textContent}` }];
    } else if (mimeType === "application/json") {
      let jsonText: string;
      try {
        jsonText = Buffer.from(imageBase64, "base64").toString("utf-8");
      } catch {
        jsonText = imageBase64;
      }
      parts = [{ text: prompt }, { text: `File: ${filename}\n\nJSON Content:\n${jsonText}` }];
    } else {
      // Image or binary (image/png, image/jpeg, application/pdf, DOCX, etc.)
      parts = [{ text: prompt }, { inlineData: { data: imageBase64, mimeType } }];
    }

    const result = await ai.models.generateContent({
      model: modelId,
      contents: [{ role: "user", parts }],
    });

    const text: string = result.text ?? "";
    const records = parseExtractionJson(stripThinkingBlocks(text));
    records.forEach((r) => { r.source_filename = filename; });
    return records;
  } catch (e: unknown) {
    const msg = (e as Error).message ?? "";
    // 429 / quota errors are fatal for the entire session — every subsequent call will also
    // fail with the same quota violation. Re-throw so the WS handler can send a proper
    // error frame, abort the ingestion loop, and show the user a meaningful message.
    if (
      msg.includes("429") ||
      msg.toLowerCase().includes("quota") ||
      msg.toLowerCase().includes("rate limit") ||
      msg.toLowerCase().includes("too many requests")
    ) {
      throw e;
    }
    console.error(`[IngestionEngine][Cloud] ${filename}: ${msg}`);
    return [];
  }
}

// ─────────────────────────────────────────────────
// LOCAL ENGINE  (Qwen 3 4B via temp_router)
// ─────────────────────────────────────────────────

/**
 * Thrown when the local LLM router / vision model is not reachable at all
 * (ECONNREFUSED / "Unable to connect"). Distinct from a transient HTTP error.
 * The WS handler catches this to immediately abort the ingestion loop and
 * send a clear error message to the frontend instead of silently producing
 * 0 records.
 */
export class RouterConnectionError extends Error {
  constructor(url: string, detail?: string, stackMode?: string) {
    let msg: string;
    if (detail) {
      // Map technical error details to user-friendly messages
      if (detail.includes("Big Brain") || (stackMode === "big_brain" && detail.includes("Brain"))) {
        msg = "🧠 Big Brain model is not ready yet. Please wait for it to finish loading (this can take 1–2 minutes) then try again.";
      } else if (detail.includes("OCR Vision") || detail.includes("8083")) {
        msg = "📄 The image reader (OCR) is not running. Switch to Ingestion mode in the stack slider to process images and PDFs.";
      } else if (detail.includes("Flash") || detail.includes("8082")) {
        if (stackMode === "big_brain") {
          msg = "🧠 Big Brain model is not ready yet. Please wait for it to finish loading then try again.";
        } else if (stackMode === "conversation" || stackMode === "ingestion-full") {
          // In conversation mode Flash+Brain run together. If Flash is down but Brain is up,
          // we already fell back; reaching here means BOTH are down.
          msg = "⚡ The AI models are not running. Check GPU Stack Status in Settings — make sure Flash and Brain slots are ready, then try again.";
        } else {
          // ingestion mode: Flash + OCR
          msg = "⚡ Flash model is not running. Switch to Ingestion mode in the stack slider, wait for the stack to load, then try again.";
        }
      } else {
        msg = `AI model not reachable — ${detail}`;
      }
    } else {
      msg = stackMode === "big_brain"
        ? "🧠 Big Brain model is not running. Switch to Big Brain mode and wait for it to finish loading (1–2 minutes)."
        : "The local AI stack is not running. Check the GPU Stack Status in Settings and wait for all required slots to show Ready.";
    }
    super(msg);
    this.name = "RouterConnectionError";
  }
}

/** Returns true when the fetch error is a connection-refused / unreachable error. */
function isRouterDown(e: unknown): boolean {
  const msg = ((e as Error)?.message ?? String(e)).toLowerCase();
  return (
    msg.includes("unable to connect") ||
    msg.includes("econnrefused") ||
    msg.includes("connection refused") ||
    msg.includes("fetch failed") ||
    msg.includes("network socket disconnected")
  );
}

export async function extractLocal(
  payload: string,
  mimeType: string,
  filename: string,
  context: string,
  settings?: Record<string, unknown>
): Promise<ExtractedRecord[]> {
  // ── Stack mode ─────────────────────────────────────────────────────────
  const stackMode = (settings?.STACK_MODE as string) || "conversation";
  const isBigBrain = stackMode === "big_brain";
  const BIG_BRAIN_MODEL = "gemini-big-brain";

  // ── Input size hint for dynamic max_tokens scaling ─────────────────────
  // Avoids spending 3 minutes exhausting 16K token budgets on tiny files.
  const inputByteHint = Math.round(payload.length * 0.75); // base64 → raw bytes approximation

  // ── Text model: route to the slot that IS running for this stack mode ──────
  //
  // Stack mode → running ports:
  //   conversation    : Brain(8081) + Flash(8082)   — no OCR
  //   flash           : Flash(8082) only
  //   ingestion       : Flash(8082) + OCR(8083)     — NO Brain(8081)
  //   ingestion-full  : Brain(8081) + Flash(8082) + OCR(8083)
  //   ocr-solo        : OCR(8083) only              — no Flash, no Brain
  //   big_brain       : Qwen3-VL-32B on 8081        — handles vision + text
  //
  // Text always goes through the router (8090) which picks the port by model alias.
  //
  // CRITICAL FIX: In ingestion mode, the Flash slot is often a tiny model (0.8B)
  // used for routing/summaries — NOT suitable for structured JSON extraction from
  // complex documents. If an OCR VL model is running on :8083, use it for text
  // extraction too — VL models handle text-only requests and produce far better JSON.
  let textModel: string;
  if (isBigBrain) {
    textModel = BIG_BRAIN_MODEL;                        // gemini-big-brain → :8081
  } else if (stackMode === "ocr-solo") {
    // Only :8083 (VL model) is running — VL models handle text-only requests too.
    textModel = (settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision"; // → :8083
  } else if (stackMode === "ingestion") {
    // Ingestion mode: Flash(:8082) + OCR-VL(:8083), no Brain(:8081).
    //
    // CRITICAL: Do NOT route text extraction to the VL model.
    // VL-Thinking models (e.g. Qwen3-VL-8B-Thinking) wrap output in
    // <think>...</think>, exhausting max_tokens before producing JSON.
    // Flash (even 0.8B) reliably produces structured JSON with /no_think.
    // VL is used ONLY for images (the vision path below handles that).
    textModel = resolveLocalModel("base", settings);    // gemini-1.5-flash → :8082
  } else if (stackMode === "flash") {
    // Flash-only mode — only :8082 is running
    textModel = resolveLocalModel("base", settings);    // gemini-1.5-flash → :8082
  } else {
    // conversation, ingestion-full, or unknown.
    //
    // IMPORTANT — thinking-model trap:
    // In conversation mode, the complex model (Brain slot / Qwen3.5-9B) is a thinking
    // model. Even with `/no_think` prefix and `chat_template_kwargs.enable_thinking=false`
    // it may still emit <think>...</think> blocks (soft hints only work if the running
    // llama-server honours chat_template_kwargs — older versions silently ignore it).
    // When thinking fills all 8192 output tokens, stripThinkingBlocks strips everything
    // → 0 records, long wait, silent failure.
    //
    // FIX: In conversation mode (Flash+Brain both running), route to Flash (:8082).
    // Flash models (Qwen3.5-0.8B to 4B) are non-thinking instruct models — they produce
    // clean JSON reliably with /no_think. Quality is lower but output is non-zero.
    // In ingestion-full mode, Brain is available and thinking is still attempted via the
    // complex model; use the base model there too for the same reason.
    textModel = resolveLocalModel("base", settings);    // gemini-1.5-flash → :8082
  }

  // Vision path (direct → OCR slot 8083): use configured OCR VL model.
  // Default = gemini-1.5-pro-vision (Qwen3-VL-8B-Thinking alias on :8083).
  const visionModel = isBigBrain
    ? BIG_BRAIN_MODEL
    : ((settings?.LOCAL_OCR_MODEL as string) || "gemini-1.5-pro-vision");

  // ── Brain mode routing summary ─────────────────────────────────────────
  if (isBigBrain) {
    plog("BRAIN_ROUTE", {
      file: filename,
      mime: mimeType,
      textModel,
      visionModel,
      mode: "big_brain",
      note: "All content routes through brain slot :8081 (Qwen3-VL-32B)",
    });
  }


  // ── Resolve URLs once from tenant settings (Docker-safe) ──────────────
  const routerUrl = getRouterUrl(settings);
  const visionUrl = isBigBrain ? routerUrl : getVisionUrl(settings, visionModel);

  // Log the routing decision so it's easy to see which model/slot is being used
  plog("EXTRACT_ROUTE", {
    file: filename,
    mime: mimeType,
    stackMode,
    textModel,
    visionModel,
    routerUrl,
    visionUrl: isBigBrain ? "(=routerUrl)" : visionUrl,
    inputBytes: fmtBytes(inputByteHint),
  });

  // ── MIME-aware routing (mirrors extractCloud) ──────────────────────────
  // The payload is always base64 from the frontend. We must decode text-based
  // formats and route images/PDFs to the vision model.

  // Every text-ish MIME must land in the text branch. JSON Lines ships as
  // application/x-ndjson (or application/jsonl) and used to match nothing here —
  // the file was silently dropped after preprocessing and produced 0 records.
  const isText =
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/x-ndjson" ||
    mimeType === "application/jsonl" ||
    mimeType === "application/json-lines";
  const isJson =
    mimeType === "application/json" ||
    mimeType === "application/x-ndjson" ||
    mimeType === "application/jsonl" ||
    mimeType === "application/json-lines";
  const isImage = mimeType.startsWith("image/");
  const isPdf = mimeType === "application/pdf";

  // ── Text / JSON / CSV → decode base64, send as text to brain LLM ──────
  if (isText || isJson) {
    let textContent: string;
    try {
      textContent = Buffer.from(payload, "base64").toString("utf-8");
    } catch {
      // payload might already be plain text (backwards compat)
      textContent = payload;
    }

    // ── TXT/text debugging: log decoded content stats ─────────────────────
    plog("TXT_DECODE", {
      file: filename,
      mime: mimeType,
      decodedLen: textContent.length,
      decodedPreview: textContent.slice(0, 120).replace(/\n/g, "\\n"),
      isEmpty: textContent.trim().length === 0,
      stackMode,
      textModel,
    });

    // ── Guard: empty/tiny text → skip LLM call (prevents wasted tokens) ──
    if (textContent.trim().length < 5) {
      plog("TXT_SKIP", { file: filename, reason: "content_too_short", len: textContent.trim().length }, "warn");
      console.warn(`[IngestionEngine][Local] Skipping ${filename}: decoded text is too short (${textContent.trim().length} chars)`);
      return [];
    }

    // ── Brain mode: verify brain slot health before extraction ─────────
    if (isBigBrain) {
      const brainHealthy = await checkSlotHealth(8081, settings);
      plog("BRAIN_SLOT_HEALTH", { port: 8081, healthy: brainHealthy, stackMode });
      if (!brainHealthy) {
        throw new RouterConnectionError(routerUrl, "Big Brain model is not ready on port 8081 — wait for it to finish loading.", stackMode);
      }
    }

    // ── Flash health check: verify Flash slot before text extraction ─────
    // In conversation/flash/ingestion modes, text is routed to Flash (:8082).
    // If the slot is down, the router returns 503 after a long timeout.
    if (!isBigBrain && stackMode !== "ocr-solo") {
      const flashHealthy = await checkSlotHealth(8082, settings);
      plog("FLASH_SLOT_HEALTH", { port: 8082, healthy: flashHealthy, stackMode });
      if (!flashHealthy) {
        // In conversation mode, Brain (:8081) may still be available — try it
        if (stackMode === "conversation" || stackMode === "ingestion-full") {
          const brainOk = await checkSlotHealth(8081, settings);
          if (brainOk) {
            plog("FLASH_DOWN_BRAIN_FALLBACK", { file: filename, stackMode }, "warn");
            textModel = resolveLocalModel("complex", settings); // route to Brain
          } else {
            throw new RouterConnectionError(routerUrl, "Flash model is not running on port 8082 and Brain is also unavailable. Restart the stack.", stackMode);
          }
        } else {
          throw new RouterConnectionError(routerUrl, "Flash model is not running on port 8082. Restart the stack or switch to a different mode.", stackMode);
        }
      }
    }

    if (mimeType === "text/csv") {
      textContent = csvToText(textContent, filename);
    }

    // ── Chunking for long text files ─────────────────────────────────────────
    // Small models (0.8B–2B) can't reliably produce structured JSON from long text.
    // Splitting also protects big models: a 73 KB JSONL export in one call always hit
    // finish_reason=length, so most records were never emitted at all.
    // Chunk size scales with the model class — flash gets small chunks, brain gets big ones.
    const isSmallModel = stackMode === "flash";
    const CHUNK_THRESHOLD = isSmallModel ? 4000 : 20_000; // chars — above this, chunk
    const CHUNK_SIZE = isSmallModel ? 3000 : 12_000;      // chars per chunk (with overlap)
    const CHUNK_OVERLAP = isSmallModel ? 200 : 500;       // overlap to preserve context

    if (textContent.length > CHUNK_THRESHOLD) {
      plog("TXT_CHUNKING", {
        file: filename, totalLen: textContent.length,
        chunkSize: CHUNK_SIZE, estimatedChunks: Math.ceil(textContent.length / (CHUNK_SIZE - CHUNK_OVERLAP)),
      });
      const chunks: string[] = [];
      for (let offset = 0; offset < textContent.length; offset += CHUNK_SIZE - CHUNK_OVERLAP) {
        let end = Math.min(offset + CHUNK_SIZE, textContent.length);
        // Walk back to nearest whitespace to avoid cutting mid-word
        if (end < textContent.length) {
          const boundary = textContent.lastIndexOf(" ", end);
          if (boundary > offset + Math.floor(CHUNK_SIZE * 0.8)) end = boundary + 1;
        }
        chunks.push(textContent.slice(offset, end));
      }
      const allChunkRecords: ExtractedRecord[] = [];
      for (let ci = 0; ci < chunks.length; ci++) {
        const chunkPayload = {
          model: textModel,
          messages: [
            { role: "system", content: isSmallModel ? buildSimpleExtractionPrompt(context) : buildExtractionPrompt(context) },
            { role: "user", content: `/no_think\nFile: ${filename} (chunk ${ci + 1}/${chunks.length})\n\n${chunks[ci]}` },
          ],
          temperature: 0.1,
          max_tokens: getMaxOutputTokens(textModel, "ingestion", 4096, chunks[ci].length),
          chat_template_kwargs: { enable_thinking: false },
        };
        try {
          plog("EXTRACT_CHUNK", { file: filename, chunk: ci + 1, total: chunks.length, model: textModel });
          const chunkRes = await fetch(routerUrl, {
            method: "POST",
            headers: localAuthHeaders(settings),
            body: JSON.stringify(chunkPayload),
            signal: AbortSignal.timeout(60_000),
          });
          if (chunkRes.ok) {
            const chunkData = await chunkRes.json();
            const raw: string = chunkData?.choices?.[0]?.message?.content ?? "";
            const stripped = stripThinkingBlocks(raw);
            const recs = parseExtractionJson(stripped);
            // Drop micro-records (word fragments from chunk boundaries or template echoes)
            const validRecs = recs.filter((r) => r.content.length > 60);
            validRecs.forEach((r) => { r.source_filename = filename; });
            allChunkRecords.push(...validRecs);
            plog("EXTRACT_CHUNK_DONE", { file: filename, chunk: ci + 1, records: validRecs.length, dropped: recs.length - validRecs.length });
          }
        } catch (chunkErr) {
          plog("EXTRACT_CHUNK_ERROR", { file: filename, chunk: ci + 1, error: (chunkErr as Error).message }, "warn");
        }
      }
      if (allChunkRecords.length > 0) {
        plog("TXT_CHUNKING_RESULT", { file: filename, totalRecords: allChunkRecords.length, chunks: chunks.length });
        return allChunkRecords;
      }
      // If chunking produced 0 records, fall through to full-text extraction below
      plog("TXT_CHUNKING_FALLTHROUGH", { file: filename, reason: "0 records from all chunks — trying full text" }, "warn");
    }

    const requestPayload = {
      model: textModel,
      messages: [
        { role: "system", content: isSmallModel ? buildSimpleExtractionPrompt(context) : buildExtractionPrompt(context) },
        // /no_think is a soft hint for Qwen3 models to skip their thinking chain.
        // chat_template_kwargs below is the hard disable (works for Qwen3 + Gemma 4).
        { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}` },
      ],
      temperature: 0.1,
      max_tokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint),
      // For ALL local models: disable thinking at the request level.
      // Qwen3 + Gemma 4 both honour chat_template_kwargs.enable_thinking=false;
      // other models silently ignore unknown parameters.
      // This is critical: thinking tokens eat the max_tokens budget and leave
      // no room for JSON output, producing 0 records per file.
      chat_template_kwargs: { enable_thinking: false },
    };

    try {
      plog("EXTRACT_START", { file: filename, path: "text", model: textModel, url: routerUrl, maxTokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint) });
      const extractTextTs = Date.now();
      const res = await fetch(routerUrl, {
        method: "POST",
        headers: localAuthHeaders(settings),
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(180_000),
      });
      if (res.status === 503) {
        const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
        throw new RouterConnectionError(routerUrl, (errBody?.error as { message?: string })?.message, settings?.STACK_MODE as string);
      }
      if (!res.ok) {
        console.error(`[IngestionEngine][Local] Text extraction HTTP ${res.status} from router`);
        plog("EXTRACT_ERROR", { file: filename, path: "text", status: res.status }, "error");
        return [];
      }
      const data = await res.json();
      // Primary: message.content  (answer after </think>)
      // Fallback: reasoning_content in case content is empty (model hit token limit mid-think)
      const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
      const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
      const finishReason: string = data?.choices?.[0]?.finish_reason ?? "";
      const tokenUsage = data?.usage ?? {};
      if (!rawContent.trim() && reasoning.trim()) {
        console.warn(`[IngestionEngine][Local] content empty — checking reasoning_content for JSON (${filename})`);
      }
      if (finishReason === "length") {
        // The model hit max_tokens — either the output was truncated mid-JSON,
        // or the model spent all tokens on thinking and never produced JSON output.
        // stripThinkingBlocks handles unclosed <think> tags (strips to end-of-string),
        // but if ALL tokens were thinking the remaining content will be empty → 0 records.
        console.warn(`[IngestionEngine][Local] finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`);
      }
      const content = rawContent.trim() ? rawContent : reasoning;
      // Debug: log a prefix of the raw response when no JSON was found so we can diagnose
      // whether the model is outputting prose, thinking blocks, or nothing at all.
      const stripped = stripThinkingBlocks(content);
      const records = parseExtractionJson(stripped);
      if (records.length === 0 && content.trim()) {
        const preview = content.slice(0, 300).replace(/\n/g, "\\n");
        console.warn(`[IngestionEngine][Local] 0 records from ${filename}. finish_reason="${finishReason}" model="${textModel}" rawLen=${rawContent.length} strippedLen=${stripped.length} preview="${preview}"`);
        plog("EXTRACT_ZERO_RECORDS", {
          file: filename, path: "text", model: textModel, finishReason,
          rawLen: rawContent.length, strippedLen: stripped.length,
          preview: content.slice(0, 200),
          prompt_tokens: tokenUsage?.prompt_tokens,
          completion_tokens: tokenUsage?.completion_tokens,
        }, "warn");
      }

      // ── Conversation-mode fallback: try Brain slot when Flash produces 0 records ──
      // In conversation mode, Flash (0.8B–4B) is too small for complex extraction tasks.
      // If it returned 0 records, try the Brain slot (9B thinking model) as a fallback.
      // The thinking trap risk is accepted here — any records are better than zero.
      if (
        records.length === 0 &&
        (stackMode === "conversation" || stackMode === "ingestion-full") &&
        textModel !== resolveLocalModel("complex", settings) // don't retry the same model
      ) {
        const brainModel = resolveLocalModel("complex", settings);
        const brainHealthy = await checkSlotHealth(8081, settings);
        if (brainHealthy) {
          plog("EXTRACT_BRAIN_FALLBACK", {
            file: filename, flashModel: textModel, brainModel,
            reason: "Flash returned 0 records — retrying with Brain slot",
          }, "warn");

          const brainPayload = {
            ...requestPayload,
            model: brainModel,
            // Use simplified prompt for Brain fallback — the full prompt is too complex
            // for thinking models which waste tokens on reasoning before JSON output.
            messages: [
              { role: "system", content: buildSimpleExtractionPrompt(context) },
              { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}` },
            ],
            // Keep enable_thinking: false — if the Brain model ignores it,
            // stripThinkingBlocks will still attempt to salvage the JSON.
          };
          try {
            const brainRes = await fetch(routerUrl, {
              method: "POST",
              headers: localAuthHeaders(settings),
              body: JSON.stringify(brainPayload),
              signal: AbortSignal.timeout(180_000),
            });
            if (brainRes.ok) {
              const brainData = await brainRes.json();
              const brainRaw: string = brainData?.choices?.[0]?.message?.content ?? "";
              const brainReasoning: string = brainData?.choices?.[0]?.message?.reasoning_content ?? "";
              const brainFinish: string = brainData?.choices?.[0]?.finish_reason ?? "";
              const brainContent = brainRaw.trim() ? brainRaw : brainReasoning;
              const brainStripped = stripThinkingBlocks(brainContent);
              const brainRecords = parseExtractionJson(brainStripped);
              plog("EXTRACT_BRAIN_RESULT", {
                file: filename, model: brainModel, records: brainRecords.length,
                finish: brainFinish, rawLen: brainRaw.length, strippedLen: brainStripped.length,
              });
              if (brainRecords.length > 0) {
                brainRecords.forEach((r) => { r.source_filename = filename; });
                return brainRecords;
              }
            }
          } catch (brainErr) {
            plog("EXTRACT_BRAIN_FALLBACK_ERROR", {
              file: filename, error: (brainErr as Error).message,
            }, "warn");
          }
        }
      }

      plog("EXTRACT_DONE", {
        file: filename,
        path: "text",
        model: textModel,
        records: records.length,
        finish: finishReason,
        rawLen: rawContent.length,
        strippedLen: stripped.length,
        durationMs: Date.now() - extractTextTs,
        prompt_tokens: tokenUsage?.prompt_tokens,
        completion_tokens: tokenUsage?.completion_tokens,
      });
      records.forEach((r) => { r.source_filename = filename; });
      return records;
    } catch (e: unknown) {
      if (e instanceof RouterConnectionError) throw e;
      if (isRouterDown(e)) throw new RouterConnectionError(routerUrl, undefined, stackMode);
      const errName = (e as Error)?.name ?? "";
      const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
      if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
        const slotHint = isBigBrain ? "Big Brain (8081)"
          : (stackMode === "ingestion" || stackMode === "flash") ? "Flash slot :8082"
          : stackMode === "ocr-solo" ? "OCR slot :8083"
          : "Brain slot :8081";
        throw new RouterConnectionError(
          routerUrl,
          `Inference timed out — is model "${textModel}" running on ${slotHint}? Check GPU Stack Status in Settings.`,
          stackMode
        );
      }
      console.error(`[IngestionEngine][Local] Text ${filename}: ${(e as Error).message}`);
      return [];
    }
  }

  // ── Image → send to local vision model (OCR slot :8083) ───────────────
  // In big_brain mode: routes to routerUrl (8090→8081 Qwen3-VL-32B) which handles vision.
  // In standard modes: routes directly to visionUrl (8083 — Qwen3-VL OCR slot).
  //
  // PDFs are NOT sent here in local mode.  FilePreprocessor converts text-layer PDFs to
  // text/plain (handled above) and image-only PDFs to image/jpeg via pdftoppm.
  // If a PDF somehow reaches this point (pdftoppm unavailable + no text layer),
  // we redirect to the text fallback instead of sending unusable PDF bytes to llama-server
  // (llama-server vision only accepts image/* MIME types, not application/pdf).
  if (isImage || isPdf) {
    if (isPdf) {
      // Redirect to text fallback — vision model can't process raw PDF bytes.
      console.warn(`[IngestionEngine][Local] PDF reached vision path (pdftoppm unavailable?) — using text fallback: ${filename}`);
      return extractLocalPdfTextFallback(payload, filename, context, textModel, settings);
    }

    // ── OCR slot health check — skip vision if :8083 is down ──────────────
    // ResourcePlanner may have unloaded the OCR slot to free VRAM.
    // Fall back to Flash text extraction (lossy but better than a silent failure).
    if (!isBigBrain) {
      const ocrHealthy = await checkSlotHealth(8083, settings);
      if (!ocrHealthy) {
        console.warn(`[IngestionEngine][Local] OCR slot :8083 unreachable — falling back to text extraction for ${filename}`);
        // Convert image to a text description request via the text model (flash/brain)
        const fallbackPayload = {
          model: textModel,
          messages: [
            { role: "system", content: buildExtractionPrompt(context) },
            { role: "user", content: `/no_think\nFile: ${filename}\n\n[Image content — OCR slot unavailable. Extract what you can from the filename and context.]` },
          ],
          temperature: 0.1,
          max_tokens: getMaxOutputTokens(textModel, "ingestion", 8192, inputByteHint),
        };
        try {
          const fallbackRes = await fetch(routerUrl, {
            method: "POST",
            headers: localAuthHeaders(settings),
            body: JSON.stringify(fallbackPayload),
            signal: AbortSignal.timeout(60_000),
          });
          if (fallbackRes.ok) {
            const fallbackData = await fallbackRes.json() as Record<string, unknown>;
            const text = ((fallbackData as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content ?? "") as string;
            return parseExtractionJson(stripThinkingBlocks(text));
          }
        } catch {
          // Both OCR and fallback failed — return empty
        }
        return [];
      }
    }

    const dataUri = `data:${mimeType};base64,${payload}`;
    const visionPayload = {
      model: visionModel,
      messages: [
        { role: "system", content: buildExtractionPrompt(context) },
        {
          role: "user",
          content: [
            // /no_think is the soft hint for Qwen3-VL and Qwen3.5 to skip the thinking chain.
            // chat_template_kwargs below is the hard disable — both are sent together.
            { type: "text", text: `/no_think\nFile: ${filename}\n\nExtract all structured records from this document image.` },
            { type: "image_url", image_url: { url: dataUri } },
          ],
        },
      ],
      temperature: 0.1,
      max_tokens: getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint),
      // Disable thinking for ALL local vision models:
      //   Gemma 4         → prevents <|channel>thought...<channel|> blocks
      //   Qwen3-VL-Thinking (default OCR, vl-*b-think variants, vl-30b) → prevents <think>...</think>
      //   Qwen3-VL-Instruct and other non-thinking models → silently ignore this parameter
      // This mirrors the text path which unconditionally sends chat_template_kwargs.
      // Without this, thinking models exhaust max_tokens on <think> and leave 0 JSON output.
      chat_template_kwargs: { enable_thinking: false },
    };    try {
      plog("EXTRACT_START", { file: filename, path: "vision", model: visionModel, url: visionUrl, inputBytes: fmtBytes(inputByteHint), maxTokens: getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint) });
      const extractVisionTs = Date.now();
      const res = await fetch(visionUrl, {
        method: "POST",
        headers: localAuthHeaders(settings),
        body: JSON.stringify(visionPayload),
        signal: AbortSignal.timeout(180_000), // vision models need more time
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        console.error(`[IngestionEngine][Local] Vision extraction HTTP ${res.status} from ${visionUrl}: ${errBody}`);
        plog("EXTRACT_ERROR", { file: filename, path: "vision", status: res.status, url: visionUrl }, "error");
        return [];
      }
      const data = await res.json();
      const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
      const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
      if (!rawContent.trim() && reasoning.trim()) {
        console.warn(`[IngestionEngine][Local] Vision: content empty — checking reasoning_content (${filename})`);
      }
      const content = rawContent.trim() ? rawContent : reasoning;
      const finishReasonV: string = data?.choices?.[0]?.finish_reason ?? "";
      const tokenUsageV = data?.usage ?? {};
      if (finishReasonV === "length") {
        console.warn(`[IngestionEngine][Local] Vision finish_reason=length for ${filename} (max_tokens=${getMaxOutputTokens(visionModel, "ingestion", 16384, inputByteHint)}) — response may be truncated`);
      }
      const strippedV = stripThinkingBlocks(content);
      const records = parseExtractionJson(strippedV);
      if (records.length === 0 && content.trim()) {
        const preview = content.slice(0, 200).replace(/\n/g, "\\n");
        console.warn(`[IngestionEngine][Local] Vision 0 records from ${filename}. finish_reason="${finishReasonV}" model="${visionModel}" rawLen=${rawContent.length} strippedLen=${strippedV.length} preview="${preview}"`);
        plog("EXTRACT_WARN", { file: filename, path: "vision", finishReason: finishReasonV, rawLen: rawContent.length, strippedLen: strippedV.length, preview: content.slice(0, 80) }, "warn");
      }
      plog("EXTRACT_DONE", {
        file: filename,
        path: "vision",
        model: visionModel,
        records: records.length,
        finish: finishReasonV,
        rawLen: rawContent.length,
        strippedLen: strippedV.length,
        durationMs: Date.now() - extractVisionTs,
        prompt_tokens: tokenUsageV?.prompt_tokens,
        completion_tokens: tokenUsageV?.completion_tokens,
      });
      records.forEach((r) => { r.source_filename = filename; });
      return records;
    } catch (e: unknown) {
      if (e instanceof RouterConnectionError) throw e;
      if (isRouterDown(e)) throw new RouterConnectionError(visionUrl, undefined, stackMode);
      // Timeout on vision slot → treat as connection failure (abort with clear message)
      const errName = (e as Error)?.name ?? "";
      const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
      if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
        const slotHint = isBigBrain ? "Big Brain (8081)" : "OCR slot :8083";
        throw new RouterConnectionError(
          visionUrl,
          `Vision model timed out — is model "${visionModel}" running on ${slotHint}? Check GPU Stack Status in Settings.`,
          stackMode
        );
      }
      console.error(`[IngestionEngine][Local] Vision ${filename}: ${(e as Error).message}`);
      return [];
    }
  }

  // ── Raw application/pdf guard ─────────────────────────────────────────
  // Raw PDF bytes should NEVER reach this point. FilePreprocessor must extract
  // text (pdf-parse) or convert to images (pdftoppm) before calling extractLocal.
  // If we're here it means: no text layer AND OCR was unavailable.
  // Decoding PDF bytes as UTF-8 produces garbage → model returns [] → silent fail.
  // Bail out with a clear log instead of wasting a full LLM call on binary garbage.
  if (mimeType === "application/pdf") {
    console.error(
      `[IngestionEngine] Raw application/pdf received for "${filename}" — ` +
      `no text layer and OCR slot :8083 not running. ` +
      `Start the stack in Ingest mode (Flash + OCR) to process this file. Skipping.`
    );
    return [];
  }

  // ── Unknown MIME → decode as text, send to brain LLM (best-effort) ────
  let textContent: string;
  try {
    textContent = Buffer.from(payload, "base64").toString("utf-8");
  } catch {
    textContent = payload;
  }

  const requestPayload = {
    model: textModel,
    messages: [
      { role: "system", content: buildExtractionPrompt(context) },
      { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content:\n${textContent}` },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(textModel, "ingestion", 16384, inputByteHint),
    // Disable thinking for all local models — see text path above for explanation
    chat_template_kwargs: { enable_thinking: false },
  };

  try {
    const res = await fetch(routerUrl, {
      method: "POST",
      headers: localAuthHeaders(settings),
      body: JSON.stringify(requestPayload),
      signal: AbortSignal.timeout(180_000),
    });
    if (res.status === 503) {
      const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new RouterConnectionError(routerUrl, (errBody?.error as { message?: string })?.message, settings?.STACK_MODE as string);
    }
    if (!res.ok) {
      console.error(`[IngestionEngine][Local] Fallback extraction HTTP ${res.status} from router`);
      return [];
    }
    const data = await res.json();
    const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
    const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
    const finishReasonF: string = data?.choices?.[0]?.finish_reason ?? "";
    if (finishReasonF === "length") {
      console.warn(`[IngestionEngine][Local] Fallback finish_reason=length for ${filename} — response may be truncated`);
    }
    const content = rawContent.trim() ? rawContent : reasoning;
    const strippedF = stripThinkingBlocks(content);
    const records = parseExtractionJson(strippedF);
    if (records.length === 0 && content.trim()) {
      const preview = content.slice(0, 200).replace(/\n/g, "\\n");
      console.warn(`[IngestionEngine][Local] Fallback 0 records from ${filename}. finish_reason="${finishReasonF}" rawLen=${rawContent.length} strippedLen=${strippedF.length} preview="${preview}"`);
    }
    records.forEach((r) => { r.source_filename = filename; });
    return records;
  } catch (e: unknown) {
    if (e instanceof RouterConnectionError) throw e;
    if (isRouterDown(e)) throw new RouterConnectionError(routerUrl, undefined, stackMode);
    const errName = (e as Error)?.name ?? "";
    const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
    if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
      throw new RouterConnectionError(
        routerUrl,
        `Inference timed out — is model "${textModel}" running? Check GPU Stack Status in Settings.`,
        stackMode
      );
    }
    console.error(`[IngestionEngine][Local] Fallback ${filename}: ${(e as Error).message}`);
    return [];
  }
}

/**
 * PDF text fallback — when the vision model is unavailable, extract text via
 * pdf-parse v2 (class-based API) and send the text to the text LLM.
 *
 * pdf-parse v2 API:
 *   new PDFParse({ data: Buffer, verbosity: 0 }) → instance
 *   instance.getText()  → TextResult { text, pages[], total }
 *   instance.destroy()  → cleanup
 *
 * Uses createRequire to load the CJS module directly, bypassing Bun's ESM
 * namespace wrapper (which leaves PDFParse as undefined via dynamic import).
 */
async function extractLocalPdfTextFallback(
  base64Payload: string,
  filename: string,
  context: string,
  model: string,
  settings?: Record<string, unknown>
): Promise<ExtractedRecord[]> {
  const routerUrl = getRouterUrl(settings);
  const inputByteHint = Math.round(base64Payload.length * 0.75);
  let textContent = "";
  try {
    const pdfBuf = Buffer.from(base64Payload, "base64");

    // Load pdf-parse v2 via createRequire
    type PdfTextResult = { text?: string };
    type PdfParserInstance = {
      getText(opts?: { pageJoiner?: string }): Promise<PdfTextResult>;
      destroy(): Promise<void>;
    };
    type PdfParseConstructor = new (opts: { data: Buffer; verbosity?: number; disableFontFace?: boolean }) => PdfParserInstance;
    let PDFParse: PdfParseConstructor | null = null;
    let VerbosityLevel: { ERRORS?: number } = { ERRORS: 0 };
    try {
      const { createRequire } = await import("module");
      const _require = createRequire(import.meta.url);
      const mod = _require("pdf-parse");
      PDFParse = mod?.PDFParse ?? null;
      VerbosityLevel = mod?.VerbosityLevel ?? { ERRORS: 0 };
    } catch { /* createRequire unavailable */ }

    if (PDFParse) {
      const parser = new PDFParse({ data: pdfBuf, verbosity: VerbosityLevel.ERRORS ?? 0, disableFontFace: true });
      const result = await parser.getText({ pageJoiner: " " });
      await parser.destroy().catch(() => {});
      textContent = result.text?.trim() ?? "";
    }

    // Last resort for uncompressed PDFs: BT/ET operator extraction
    if (!textContent || textContent.length < 20) {
      const raw = pdfBuf.toString("latin1");
      const blocks: string[] = [];
      const btEtRegex = /BT\s([\s\S]*?)\sET/g;
      let match;
      while ((match = btEtRegex.exec(raw)) !== null) {
        const tjRegex = /\(([^)]*)\)/g;
        let tj;
        while ((tj = tjRegex.exec(match[1])) !== null) {
          const decoded = tj[1]
            .replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t")
            .replace(/\\\\/g, "\\").replace(/\\([()])/g, "$1");
          if (decoded.trim()) blocks.push(decoded);
        }
      }
      textContent = blocks.join(" ").trim();
    }

    if (!textContent || textContent.length < 20) {
      console.warn("[IngestionEngine][Local] PDF text extraction yielded too little text");
      return [];
    }
  } catch (e: unknown) {
    console.error("[IngestionEngine][Local] PDF text fallback decode failed:", (e as Error).message);
    return [];
  }

  const requestPayload = {
    model,
    messages: [
      { role: "system", content: buildExtractionPrompt(context) },
      // /no_think disables thinking chain so all tokens go to JSON output.
      { role: "user", content: `/no_think\nFile: ${filename}\n\nDocument Content (extracted text):\n${textContent}` },
    ],
    temperature: 0.1,
    max_tokens: getMaxOutputTokens(model, "ingestion", 16384, inputByteHint),
    // Gemma 4: disable thinking at the request level (prevents <|channel>thought...<channel|> blocks)
    // All local models: disable thinking so budget goes to JSON output
    chat_template_kwargs: { enable_thinking: false },
  };

  try {
    const res = await fetch(routerUrl, {
      method: "POST",
      headers: localAuthHeaders(settings),
      body: JSON.stringify(requestPayload),
      signal: AbortSignal.timeout(180_000),
    });
    if (res.status === 503) {
      const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
      throw new RouterConnectionError(routerUrl, (errBody?.error as { message?: string })?.message, settings?.STACK_MODE as string);
    }
    if (!res.ok) {
      console.error(`[IngestionEngine][Local] PDF text fallback HTTP ${res.status}`);
      return [];
    }
    const data = await res.json();
    const rawContent: string = data?.choices?.[0]?.message?.content ?? "";
    const reasoning: string  = data?.choices?.[0]?.message?.reasoning_content ?? "";
    const content = rawContent.trim() ? rawContent : reasoning;
    const records = parseExtractionJson(stripThinkingBlocks(content));
    records.forEach((r) => { r.source_filename = filename; });
    return records;
  } catch (e: unknown) {
    if (e instanceof RouterConnectionError) throw e;
    if (isRouterDown(e)) throw new RouterConnectionError(routerUrl, undefined, settings?.STACK_MODE as string);
    const errName = (e as Error)?.name ?? "";
    const errMsg  = ((e as Error)?.message ?? String(e)).toLowerCase();
    if (errName === "AbortError" || errMsg.includes("timed out") || errMsg.includes("timeout")) {
      throw new RouterConnectionError(
        routerUrl,
        `Inference timed out — is model "${model}" running? Check GPU Stack Status in Settings.`,
        settings?.STACK_MODE as string
      );
    }
    console.error(`[IngestionEngine][Local] PDF text fallback ${filename}: ${(e as Error).message}`);
    return [];
  }
}

// ─────────────────────────────────────────────────
// MAIN ROUTER
// ─────────────────────────────────────────────────

/**
 * Extract structured records from one document page / file.
 *
 * Amorphic MIME routing:
 *   image/png, image/jpeg  → Gemini Vision (cloud) or Qwen Vision (local)
 *   text/plain, text/markdown, text/csv → text prompt (no inlineData)
 *   application/json       → structured text prompt
 *   application/pdf, DOCX  → binary inlineData (Gemini reads natively)
 *
 * @param payload     base64 string (image/binary) OR plain text string
 * @param mimeType    MIME type of payload
 * @param filename    original filename (used for source attribution)
 * @param context     global context label (company name + year, or user input)
 * @param mode        "cloud" | "local"
 * @param googleApiKey required for cloud mode
 * @param settings    tenant settings for model resolution
 */
export async function extractPage(
  payload: string,
  mimeType: string,
  filename: string,
  context: string,
  mode: ProcessingMode,
  googleApiKey?: string,
  settings?: Record<string, unknown>
): Promise<ExtractedRecord[]> {
  if (mode === "local") {
    // Local mode: route based on MIME type — text gets decoded, images go to vision model
    return extractLocal(payload, mimeType, filename, context, settings);
  }

  if (!googleApiKey) {
    console.error("[IngestionEngine] GOOGLE_API_KEY required for cloud mode");
    return [];
  }

  const cloudModel = resolveOcrModel("cloud", settings);
  return extractCloud(payload, mimeType, filename, context, googleApiKey, cloudModel, settings);
}

